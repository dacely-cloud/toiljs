/** `toiljs start` over real sockets: what an anonymous client can and cannot make it do. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { startBackend } from '../src/backend/index.js';
import {
    type BuiltServerOptions,
    type RunningBuiltServer,
    startBuiltServer,
} from '../src/devserver/production.js';
import { AUTH_MAX_BODY_LENGTH, AUTH_POST_ROUTES } from '../src/devserver/http/auth-routes.js';
import { __resetDbForTests } from '../src/devserver/db/index.js';

/** A guest that reports what the host told it. */
const APP = `
import {Server,Request,Response,ToilHandler} from 'toiljs/server/runtime';
@external('env','client_ip') declare function clientIp(out: usize, cap: i32): i32;
class Handler extends ToilHandler {
  handle(req:Request):Response {
    if(req.path=='/ip'){
      const out=new Uint8Array(64);
      const length=clientIp(out.dataStart,64);
      return Response.text(String.UTF8.decodeUnsafe(out.dataStart,length));
    }
    if(req.path=='/length')return Response.text(req.body.length.toString());
    if(req.path=='/auth-mark')return Response.text('toil-auth-salt-v1:');
    if(req.path=='/go'){
      const next=String.UTF8.decodeUnsafe(req.body.dataStart,req.body.length);
      const response=Response.empty(302); response.setHeader('location',next); return response;
    }
    return Response.notFound();
  }
}
Server.handler=():ToilHandler=>new Handler();
export * from 'toiljs/server/runtime/exports';
`;
let guest: string;
beforeAll(() => {
    guest = fs.mkdtempSync(join(tmpdir(), 'toil-self-host-app-'));
    fs.mkdirSync(join(guest, 'node_modules'));
    fs.symlinkSync(resolve('.'), join(guest, 'node_modules/toiljs'));
    fs.writeFileSync(join(guest, 'app.ts'), APP);
    const compiled = spawnSync(
        process.execPath,
        [
            resolve('node_modules/toilscript/bin/toilscript.js'),
            ...['app.ts', '-o', 'app.wasm', '--runtime', 'stub', '--memoryBase', '65536'],
        ],
        { cwd: guest, encoding: 'utf8' },
    );
    expect(compiled.status, compiled.stdout + compiled.stderr).toBe(0);
});
afterAll(() => {
    fs.rmSync(guest, { recursive: true, force: true });
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    return port;
}

function project(): string {
    const root = fs.mkdtempSync(join(tmpdir(), 'toil-self-host-'));
    fs.mkdirSync(join(root, 'client'));
    fs.writeFileSync(join(root, 'client/index.html'), '<!doctype html><title>home</title>');
    cleanups.push(() => {
        __resetDbForTests();
        fs.rmSync(root, { recursive: true, force: true });
    });
    return root;
}

async function serve(options: Partial<BuiltServerOptions> = {}): Promise<RunningBuiltServer> {
    const root = project();
    const server = await startBuiltServer({
        root,
        staticRoot: join(root, 'client'),
        port: await freePort(),
        threads: 1,
        wasmFile: join(guest, 'app.wasm'),
        ...options,
    });
    cleanups.push(() => server.close());
    return server;
}

interface Peer {
    readonly socket: WebSocket;
    readonly received: string[];
}

async function connect(port: number): Promise<Peer> {
    const socket = new WebSocket(`ws://127.0.0.1:${String(port)}/_toil`);
    const received: string[] = [];
    await new Promise<void>((resolve, reject) => {
        socket.addEventListener('error', () => {
            reject(new Error('connect failed'));
        });
        socket.addEventListener('message', (event) => {
            received.push(String(event.data));
            resolve(); // the greeting
        });
    });
    cleanups.push(() => {
        socket.close();
    });
    return { socket, received };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));

describe('live-update channel', () => {
    it.each(['built server', 'static backend'])(
        'does not pass messages between visitors, but still broadcasts (%s)',
        async (kind) => {
            let server: RunningBuiltServer;
            if (kind === 'built server') server = await serve();
            else {
                server = await startBackend({
                    root: join(project(), 'client'),
                    port: await freePort(),
                });
                cleanups.push(() => server.close());
            }
            const [alice, bob] = [await connect(server.port), await connect(server.port)];
            alice.socket.send('injected');
            await settle();
            server.broadcast('from the server');
            await settle();
            expect(alice.received.slice(1)).toEqual(['from the server']);
            expect(bob.received.slice(1)).toEqual(['from the server']);
            expect(server.clientCount()).toBe(2);
        },
    );

    it('passes them when the application opts in', async () => {
        const server = await serve({ channelRelay: true });
        const [alice, bob] = [await connect(server.port), await connect(server.port)];
        alice.socket.send('hello');
        await settle();
        expect(bob.received.slice(1)).toEqual(['hello']);
        expect(alice.received.slice(1)).toEqual(['hello']);
    });
});

describe('client address over HTTP', () => {
    const ask = async (server: RunningBuiltServer, forwarded: string): Promise<string> => {
        const response = await fetch(`http://127.0.0.1:${String(server.port)}/ip`, {
            headers: { 'x-forwarded-for': forwarded },
        });
        return response.text();
    };

    it('ignores a forwarded address unless its proxy is configured', async () => {
        expect(await ask(await serve(), '198.51.100.7')).toBe('127.0.0.1');
        const proxied = await serve({ trustedProxies: ['127.0.0.1'] });
        expect(await ask(proxied, '198.51.100.7, 203.0.113.9')).toBe('203.0.113.9');
    });
});

describe('response headers', () => {
    it('never lets a header value start another header or the body', async () => {
        const server = await serve();
        const go = (next: string): Promise<Response> =>
            fetch(`http://127.0.0.1:${String(server.port)}/go`, {
                method: 'POST',
                body: next,
                redirect: 'manual',
            });
        const safe = await go('/a?b=c');
        expect([safe.status, safe.headers.get('location')]).toEqual([302, '/a?b=c']);
        for (const next of ['/a\r\nset-cookie: evil=1\r\n\r\n<script>', '/a\nx: y', '/a\0']) {
            const response = await go(next);
            expect(response.status).toBe(500);
            expect(response.headers.get('set-cookie')).toBeNull();
            expect(await response.text()).toBe('internal error\n');
        }
    });
});

describe('request bodies', () => {
    const post = (server: RunningBuiltServer, path: string, bytes: number): Promise<Response> =>
        fetch(`http://127.0.0.1:${String(server.port)}${path}`, {
            method: 'POST',
            body: new Uint8Array(bytes),
        });

    it('lists every route of the built-in auth controller', () => {
        const source = fs.readFileSync(resolve('server/auth/AuthController.ts'), 'utf8');
        const routes = [...source.matchAll(/^ {4}@post\('([^']+)'\)$/gm)].map(
            (match) => `/auth${match[1]}`,
        );
        expect([...AUTH_POST_ROUTES].sort()).toEqual(routes.sort());
    });

    it('refuses a body no auth route reads, and still takes 8 MiB elsewhere', async () => {
        const server = await serve();
        const limit = 8 * 1024 * 1024 - 4096; // the request envelope shares the 8 MiB
        expect(await (await post(server, '/length', limit)).text()).toBe(String(limit));
        expect((await post(server, '/auth/login/start', AUTH_MAX_BODY_LENGTH)).status).toBe(404);
        await expect(post(server, '/auth/login/start', AUTH_MAX_BODY_LENGTH + 1)).rejects.toThrow();
        const chunked = new ReadableStream<Uint8Array>({
            start: (controller) => {
                for (let i = 0; i < 40; i++) controller.enqueue(new Uint8Array(1024));
                controller.close();
            },
        });
        const init: RequestInit & { duplex: 'half' } = {
            method: 'POST',
            body: chunked,
            duplex: 'half',
        };
        await expect(
            fetch(`http://127.0.0.1:${String(server.port)}/auth/login/start`, init),
        ).rejects.toThrow();
    });

    it('bounds the bodies held at once, keeps serving small requests, and frees an abandoned upload', async () => {
        const size = 1024 * 1024;
        const server = await serve({ maxBufferedBodies: 2 * size });
        const stall = async (): Promise<Socket> => {
            const socket = createConnection(server.port, '127.0.0.1');
            await once(socket, 'connect');
            socket.write(
                `POST /length HTTP/1.1\r\nhost: x\r\ncontent-length: ${String(size)}\r\n\r\nabc`,
            );
            return socket;
        };
        const stalled = [await stall(), await stall()];
        await settle();
        const refused = await post(server, '/length', size);
        expect([refused.status, refused.headers.get('retry-after')]).toEqual([503, '1']);
        expect(await (await post(server, '/length', 64 * 1024)).text()).toBe('65536');
        for (const socket of stalled) socket.destroy();
        await settle();
        const results = await Promise.all([
            post(server, '/length', size),
            post(server, '/length', size),
        ]);
        expect(results.map((response) => response.status)).toEqual([200, 200]);
        expect((await post(server, '/length', size)).status).toBe(200);
    });
});
