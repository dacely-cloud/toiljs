/**
 * Built-app self-host server: static assets + ToilScript wasm dispatch + edge
 * SSR template assembly. This is the production counterpart to the dev front
 * server, except the fallback is the built client directory instead of Vite.
 */
import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { type MiddlewareNext, type Request, type Response, Server } from '@dacely/hyper-express';
import pc from 'picocolors';

import {
    installChannel,
    installSecurityHeaders,
    sendSecureStaticFile,
    writeResponseHeader,
} from 'toiljs/backend';

import type { EmailBackendConfig } from 'toiljs/shared';

import type { ResolvedDaemonConfig } from './daemon/host.js';
import { startDaemonWorker, type RunningDaemonWorker } from './daemon/runtime.js';
import { enforceAuthSecrets, requireAuthSecrets } from './config/auth-secrets.js';
import { configureDbPersistence } from './db/index.js';
import { EmailVisibility, initEmailService, setEmailVisibility } from './email/index.js';
import { AUTH_MAX_BODY_LENGTH, AUTH_POST_ROUTES, mountsAuthRoutes } from './http/auth-routes.js';
import { BodyBudget, bodyBudgetPerProcess } from './http/body-budget.js';
import { ClientAddress, trustedProxies } from './http/client-address.js';
import {
    assembleRouteSsr,
    dispatchEnvelopeRequest,
    installRuntimeErrorHandler,
    isDispatchableMethod,
    prepareSsrResponse,
    prepareWasmResponse,
    resolveDynamicFile,
    resolveStaticFile,
    runtimeServerOptions,
    toEnvelopeRequest,
} from './http/runtime.js';
import {
    isWorkerToPrimaryMessage,
    type ThreadedReply,
    type ThreadedRequest,
    type WorkerToPrimaryMessage,
} from './production-ipc.js';
import { WasmServerModule } from './runtime/module.js';
import { buildSsrRoutes, type DevSsrTemplate, pathnameOf, type SsrRoute } from './ssr.js';

const CORS_METHODS = 'GET, POST, OPTIONS, PUT, PATCH, DELETE';
const CORS_HEADERS = 'X-Requested-With, content-type';

export interface BuiltServerOptions {
    /** Project root; wasm sendfile paths and local data resolve here. */
    readonly root: string;
    /** Built client directory, usually `<root>/build/client`. */
    readonly staticRoot: string;
    /** Built server wasm, usually `<root>/build/server/release.wasm`. */
    readonly wasmFile?: string;
    /** Built cold daemon wasm, usually `<root>/build/server/release-cold.wasm`. */
    readonly coldWasmFile?: string;
    /** Which layer the self-host process emulates. Default `all`. */
    readonly nodeMode?: string;
    /** Daemon (L4) config mirror used by the self-host daemon runtime. */
    readonly daemon?: ResolvedDaemonConfig;
    /** Emit application `Log` messages. Default false in production. */
    readonly logging?: boolean;
    /** Listening port. Default `3000`. */
    readonly port?: number;
    /** Bind host. Default `127.0.0.1`. */
    readonly host?: string;
    /** Extra origins allowed to open the WebSocket channel. */
    readonly allowedOrigins?: readonly string[];
    /** WebSocket channel path. Default `/_toil`. */
    readonly wsPath?: string;
    /** Pass messages from each channel client to all clients of the same worker. Default `false`. */
    readonly channelRelay?: boolean;
    /** Send permissive CORS headers + handle preflight. Default `true`. */
    readonly cors?: boolean;
    /** Max request body bytes. Default 8 MB. */
    readonly maxBodyLength?: number;
    /** Request-body bytes one HTTP process holds at once; a body above 64 KiB that does not fit gets
     * 503. Default: an equal share of 256 MiB, and at least four bodies of `maxBodyLength`. */
    readonly maxBufferedBodies?: number;
    /** Reverse proxies whose `X-Forwarded-For` is believed. Default none: the client is the
     * socket peer. `TOILJS_TRUSTED_PROXIES` (comma separated) replaces the list. */
    readonly trustedProxies?: readonly string[];
    /** Optional self-host email config, secrets still come from env/.env.secrets. */
    readonly email?: EmailBackendConfig;
    /**
     * Number of production HTTP workers for `toiljs start`. Default `auto`
     * (`os.availableParallelism()`). Set `1` to run a single in-process server.
     * L4 uses a separate worker thread regardless of this count.
     */
    readonly threads?: number | 'auto';
}

export interface RunningBuiltServer {
    readonly port: number;
    readonly host: string;
    readonly wsPath: string;
    broadcast(message: string): void;
    clientCount(): number;
    close(): Promise<void>;
}

interface TemplateIndexEntry {
    route: string;
    name: string;
    hash?: string;
}

interface BuiltServerPaths {
    readonly port: number;
    readonly host: string;
    readonly wsPath: string;
    readonly cors: boolean;
    readonly projectRoot: string;
    readonly staticRoot: string;
    readonly indexHtml: string;
}

interface BuiltRuntime {
    readonly projectRoot: string;
    readonly module: WasmServerModule | null;
    readonly ssrRoutes: readonly SsrRoute[];
}

interface BuiltHttpRuntimeOptions {
    readonly onClientCount?: (count: number) => void;
}

type DynamicHandler = (request: Request, response: Response) => Promise<boolean>;

function resolveBuiltServerPaths(options: BuiltServerOptions): BuiltServerPaths {
    const port = options.port ?? 3000;
    const host = options.host ?? '127.0.0.1';
    const wsPath = options.wsPath ?? '/_toil';
    const staticRoot = path.resolve(options.staticRoot);
    const indexHtml = path.join(staticRoot, 'index.html');
    if (!fs.existsSync(indexHtml)) {
        throw new Error(`No build found in ${staticRoot}. Run \`toiljs build\` first.`);
    }
    return {
        port,
        host,
        wsPath,
        cors: options.cors ?? true,
        projectRoot: path.resolve(options.root),
        staticRoot,
        indexHtml,
    };
}

function resolveThreadCount(threads: BuiltServerOptions['threads']): number {
    const raw = process.env.TOILJS_THREADS ?? threads;
    if (raw === undefined || raw === 'auto') return Math.max(1, availableParallelism());
    const n = typeof raw === 'number' ? raw : Number.parseInt(raw, 10);
    if (!Number.isFinite(n)) return Math.max(1, availableParallelism());
    return Math.max(1, Math.min(128, Math.floor(n)));
}

function headerValue(
    headers: readonly (readonly [string, string])[],
    name: string,
): string | undefined {
    const lower = name.toLowerCase();
    return headers.find(([k]) => k.toLowerCase() === lower)?.[1];
}

function textReply(status: number, body: string): ThreadedReply {
    return {
        kind: 'response',
        status,
        headers: [['content-type', 'text/plain; charset=utf-8']],
        body: new TextEncoder().encode(body),
        sendfile: null,
    };
}

function preparedReply(out: {
    readonly status: number;
    readonly headers: readonly (readonly [string, string])[];
    readonly body: Uint8Array;
    readonly sendfile: string | null;
}): ThreadedReply {
    return {
        kind: 'response',
        status: out.status,
        headers: out.headers,
        body: out.body,
        sendfile: out.sendfile,
    };
}

function sendThreadedReply(response: Response, reply: ThreadedReply): boolean {
    if (reply.kind === 'fallback') return false;
    response.status(reply.status);
    for (const [name, value] of reply.headers) writeResponseHeader(response, name, value);
    if (reply.sendfile !== null) {
        response.sendFile(reply.sendfile);
        return true;
    }
    response.send(Buffer.from(reply.body.buffer, reply.body.byteOffset, reply.body.length));
    return true;
}

function parseSlotsManifest(
    slotsFile: string,
): { entries: { id: number; offset: number }[]; hash: Uint8Array } | null {
    const bin = fs.readFileSync(slotsFile);
    if (bin.length < 46) return null;
    if (bin.subarray(0, 4).toString('ascii') !== 'TSLT') return null;
    const n = bin.readUInt16LE(44);
    if (bin.length < 46 + n * 8) return null;
    const entries: { id: number; offset: number }[] = [];
    let o = 46;
    for (let i = 0; i < n; i++) {
        entries.push({ offset: bin.readUInt32LE(o), id: bin.readUInt16LE(o + 4) });
        o += 8;
    }
    return { entries, hash: Buffer.from(bin.subarray(12, 44)) };
}

function isTemplateIndexEntry(value: unknown): value is TemplateIndexEntry {
    if (typeof value !== 'object' || value === null) return false;
    const v = value as Record<string, unknown>;
    return typeof v.route === 'string' && typeof v.name === 'string';
}

/** Loads built SSR templates from `<staticRoot>/_ssr/templates.json`. */
export function loadBuiltSsrTemplates(staticRoot: string): DevSsrTemplate[] {
    const ssrDir = path.join(staticRoot, '_ssr');
    const indexFile = path.join(ssrDir, 'templates.json');
    if (!fs.existsSync(indexFile)) return [];
    let index: unknown;
    try {
        index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    } catch {
        return [];
    }
    if (!Array.isArray(index)) return [];

    const out: DevSsrTemplate[] = [];
    for (const item of index) {
        if (!isTemplateIndexEntry(item)) continue;
        if (!/^[A-Za-z0-9_]+$/.test(item.name)) continue;
        const tmplFile = path.join(ssrDir, `${item.name}.tmpl`);
        const slotsFile = path.join(ssrDir, `${item.name}.slots`);
        if (!fs.existsSync(tmplFile) || !fs.existsSync(slotsFile)) continue;
        const parsed = parseSlotsManifest(slotsFile);
        if (parsed === null) continue;
        out.push({
            pattern: item.route,
            name: item.name,
            tmpl: fs.readFileSync(tmplFile),
            entries: parsed.entries,
            hash: parsed.hash,
        });
    }
    return out;
}

function createBuiltRuntime(options: BuiltServerOptions, paths: BuiltServerPaths): BuiltRuntime {
    setEmailVisibility(EmailVisibility.Private);
    const emailInit = initEmailService(paths.projectRoot, options.email);
    if (emailInit.service !== null) {
        process.stdout.write(pc.dim(`  email enabled: ${emailInit.note}`) + '\n');
    } else if (emailInit.note !== null) {
        process.stdout.write(pc.yellow('  ! ') + pc.dim(`email off: ${emailInit.note}`) + '\n');
    }

    const module =
        options.wasmFile !== undefined && fs.existsSync(options.wasmFile)
            ? new WasmServerModule(options.wasmFile, options.logging === true)
            : null;
    if (module !== null) {
        try {
            module.refresh();
        } catch (e) {
            process.stdout.write(pc.red(`  x server wasm failed to load: ${String(e)}`) + '\n');
        }
    }

    const ssrRoutes = buildSsrRoutes(loadBuiltSsrTemplates(paths.staticRoot));
    if (ssrRoutes.length > 0) {
        process.stdout.write(
            pc.dim(`  edge SSR: ${String(ssrRoutes.length)} route(s) served server-side`) + '\n',
        );
    }

    configureDbPersistence(path.join(paths.projectRoot, '.toil', 'devdata.json'));
    return { projectRoot: paths.projectRoot, module, ssrRoutes };
}

function startBuiltDaemon(
    options: BuiltServerOptions,
    paths: BuiltServerPaths,
): RunningDaemonWorker | null {
    configureDbPersistence(path.join(paths.projectRoot, '.toil', 'devdata.json'));
    return startDaemonWorker({
        coldWasmFile: options.coldWasmFile,
        hotWasmFile: options.wasmFile,
        nodeMode: options.nodeMode,
        daemon: options.daemon,
        logging: options.logging === true,
    });
}

async function handleBuiltRuntimeRequest(
    runtime: BuiltRuntime,
    request: ThreadedRequest,
): Promise<ThreadedReply> {
    const envelopeReq = {
        method: request.method,
        path: request.url,
        headers: request.headers,
        body: request.body,
        clientIp: request.clientIp,
    };
    const dispatchable = isDispatchableMethod(request.method);
    if (dispatchable && runtime.module !== null && runtime.module.available) {
        const hasAuth =
            headerValue(request.headers, 'cookie') !== undefined ||
            headerValue(request.headers, 'authorization') !== undefined;
        try {
            const dispatch = await dispatchEnvelopeRequest({
                module: runtime.module,
                envelopeReq,
                method: request.method,
                url: request.url,
                cacheHost: headerValue(request.headers, 'host') ?? 'self-host',
                hasAuth,
            });
            if (dispatch.result !== null) {
                return preparedReply(
                    prepareWasmResponse(runtime.projectRoot, dispatch.result, 'toil'),
                );
            }
        } catch (e) {
            process.stdout.write(
                pc.red(`  x ${request.method} ${request.path} server error: ${String(e)}`) + '\n',
            );
            return textReply(500, 'internal error\n');
        }
    }

    if (request.method === 'GET' || request.method === 'HEAD') {
        const route = runtime.ssrRoutes.find((r) => r.test(pathnameOf(request.url)));
        if (route !== undefined) {
            try {
                const out = assembleRouteSsr(route, runtime.module, envelopeReq);
                if (out !== null) {
                    return preparedReply(
                        prepareSsrResponse(out, request.method === 'HEAD', 'toil'),
                    );
                }
            } catch (e) {
                process.stdout.write(pc.red(`  x SSR ${request.path}: ${String(e)}`) + '\n');
                return textReply(500, 'internal error\n');
            }
        }
        return { kind: 'fallback' };
    }

    return textReply(404, 'not found\n');
}

async function startBuiltHttpServer(
    options: BuiltServerOptions,
    paths: BuiltServerPaths,
    dynamicHandler: DynamicHandler,
    runtimeOptions: BuiltHttpRuntimeOptions = {},
): Promise<RunningBuiltServer> {
    const cors = paths.cors;

    const app = new Server(runtimeServerOptions(options));

    installSecurityHeaders(app);

    installRuntimeErrorHandler(app);

    if (cors) {
        app.use((request: Request, response: Response, next: MiddlewareNext) => {
            if (request.method !== 'OPTIONS') {
                response.setHeader('Access-Control-Allow-Origin', '*');
                response.setHeader('Access-Control-Allow-Methods', CORS_METHODS);
                response.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
            }
            response.removeHeader('uWebSockets');
            next();
        });
        app.options('/*', (_request: Request, response: Response) => {
            response.setHeader('Access-Control-Allow-Origin', '*');
            response.setHeader('Access-Control-Allow-Methods', CORS_METHODS);
            response.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
            response.setHeader('Access-Control-Max-Age', '86400');
            response.status(204).send();
        });
    }

    const channel = installChannel(app, {
        path: paths.wsPath,
        allowedOrigins: options.allowedOrigins,
        relay: options.channelRelay,
        onClientCount: runtimeOptions.onClientCount,
    });

    const { max_body_length: bodyLimit } = runtimeServerOptions(options);
    const budget = new BodyBudget(
        bodyLimit,
        options.maxBufferedBodies ?? bodyBudgetPerProcess(bodyLimit, 1),
    );

    const handle = async (request: Request, response: Response): Promise<void> => {
        response.removeHeader('uWebSockets');

        if (request.method === 'GET' || request.method === 'HEAD') {
            const file = resolveStaticFile(paths.staticRoot, request.path);
            if (file !== null) {
                sendSecureStaticFile(response, file);
                return;
            }
        }

        const release = budget.reserve(request, response);
        if (release === null) {
            response.setHeader('retry-after', '1');
            response.status(503).send('too many uploads at once\n');
            return;
        }
        try {
            if (await dynamicHandler(request, response)) return;
        } finally {
            release();
        }

        if (request.method === 'GET' || request.method === 'HEAD') {
            // Serve the route's OWN prerendered HTML if the build baked one
            // (`<route>/index.html`, written by prerender.ts/ssg.ts with that route's metadata);
            // otherwise fall back to the root shell for client-side routing. Without this per-route
            // lookup EVERY route served the root index.html, so view-source on e.g. /login showed
            // the home page's <head> (title/description/canonical/og) instead of the page's own.
            const routeHtml = resolveStaticFile(paths.staticRoot, `${request.path}/index.html`);
            // A dynamic route with no baked concrete page is served by its bracket template
            // (`blog/[id].html`) matched the way the client router matches, mirroring the edge; the
            // client then hydrates it for the concrete URL. Falls back to the root shell if none.
            const dynHtml =
                routeHtml === null ? resolveDynamicFile(paths.staticRoot, request.path) : null;
            sendSecureStaticFile(response, routeHtml ?? dynHtml ?? paths.indexHtml);
            return;
        }

        response.status(404).send('not found\n');
    };
    if (mountsAuthRoutes(options.wasmFile)) {
        const max_body_length = Math.min(AUTH_MAX_BODY_LENGTH, bodyLimit);
        for (const route of AUTH_POST_ROUTES) app.post(route, { max_body_length }, handle);
    }
    app.any('/*', handle);

    await app.listen(paths.port, paths.host);

    return {
        port: paths.port,
        host: paths.host,
        wsPath: paths.wsPath,
        ...channel,
        close: async (): Promise<void> => {
            await app.shutdown();
        },
    };
}

async function toThreadedRequest(
    request: Request,
    id: number,
    clients: ClientAddress,
): Promise<ThreadedRequest> {
    const envelopeReq = await toEnvelopeRequest(request, clients);
    return {
        id,
        method: request.method,
        url: request.url,
        path: request.path,
        headers: envelopeReq.headers,
        body: envelopeReq.body,
        clientIp: envelopeReq.clientIp ?? '',
    };
}

async function startBuiltServerSingle(options: BuiltServerOptions): Promise<RunningBuiltServer> {
    const paths = resolveBuiltServerPaths(options);
    const clients = new ClientAddress(trustedProxies(options.trustedProxies));
    const runtime = createBuiltRuntime(options, paths);
    const daemon = startBuiltDaemon(options, paths);
    try {
        const server = await startBuiltHttpServer(options, paths, async (request, response) => {
            const reply = await handleBuiltRuntimeRequest(
                runtime,
                await toThreadedRequest(request, 0, clients),
            );
            return sendThreadedReply(response, reply);
        });
        return {
            ...server,
            close: async (): Promise<void> => {
                await daemon?.close();
                await server.close();
            },
        };
    } catch (e) {
        await daemon?.close();
        throw e;
    }
}

export interface BuiltServerWorkerController {
    request(request: ThreadedRequest): Promise<ThreadedReply>;
    clientCount(count: number): void;
}

export async function startBuiltServerWorker(
    options: BuiltServerOptions,
    controller: BuiltServerWorkerController,
): Promise<RunningBuiltServer> {
    const paths = resolveBuiltServerPaths(options);
    const clients = new ClientAddress(trustedProxies(options.trustedProxies));
    let nextRequestId = 1;
    return startBuiltHttpServer(
        { ...options, threads: 1 },
        paths,
        async (request, response) => {
            const reply = await controller.request(
                await toThreadedRequest(request, nextRequestId++, clients),
            );
            return sendThreadedReply(response, reply);
        },
        { onClientCount: (count) => controller.clientCount(count) },
    );
}

function sendToWorker(worker: ChildProcess, message: object): void {
    try {
        worker.send?.(message);
    } catch {
        // Worker is already gone; the exit handler will respawn or close it.
    }
}

function stopWorker(worker: ChildProcess): Promise<void> {
    return new Promise((resolve) => {
        if (worker.exitCode !== null || worker.signalCode !== null) {
            resolve();
            return;
        }
        const hard = setTimeout(() => {
            try {
                worker.kill('SIGTERM');
            } catch {
                // already closed
            }
            resolve();
        }, 1500);
        hard.unref();
        worker.once('exit', () => {
            clearTimeout(hard);
            resolve();
        });
        sendToWorker(worker, { toil: 'shutdown' });
    });
}

async function startThreadedBuiltServer(
    options: BuiltServerOptions,
    threads: number,
): Promise<RunningBuiltServer> {
    const paths = resolveBuiltServerPaths(options);
    const runtime = createBuiltRuntime(options, paths);
    const daemon = startBuiltDaemon(options, paths);
    const workerScript = fileURLToPath(new URL('./production-worker.js', import.meta.url));
    const workers = new Map<number, ChildProcess>();
    const clientCounts = new Map<number, number>();
    let closing = false;

    const handleMessage = (worker: ChildProcess, message: WorkerToPrimaryMessage): void => {
        switch (message.toil) {
            case 'clientCount':
                clientCounts.set(message.workerId, message.count);
                return;
            case 'request':
                void Promise.resolve()
                    .then(() => handleBuiltRuntimeRequest(runtime, message.request))
                    .then((reply) =>
                        sendToWorker(worker, {
                            toil: 'reply',
                            id: message.request.id,
                            reply,
                        }),
                    )
                    .catch((e: unknown) =>
                        sendToWorker(worker, {
                            toil: 'reply',
                            id: message.request.id,
                            reply: textReply(500, `internal error: ${String(e)}\n`),
                        }),
                    );
                return;
            case 'ready':
                return;
        }
    };

    const spawnWorker = (workerId: number, initial: boolean): Promise<void> =>
        new Promise((resolve, reject) => {
            const worker = fork(workerScript, [], {
                stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
                env: process.env,
                // Structured clone carries bodies as bytes; JSON would need base64 text.
                serialization: 'advanced',
            });
            workers.set(workerId, worker);
            clientCounts.set(workerId, 0);

            let ready = false;
            const failInitial = (error: Error): void => {
                if (!initial || ready) return;
                reject(error);
            };

            worker.on('message', (value: unknown) => {
                if (!isWorkerToPrimaryMessage(value)) return;
                if (value.toil === 'ready') {
                    ready = true;
                    resolve();
                    return;
                }
                handleMessage(worker, value);
            });
            worker.once('error', (error) => {
                failInitial(error);
            });
            worker.once('exit', (code, signal) => {
                workers.delete(workerId);
                clientCounts.delete(workerId);
                if (closing) return;
                if (!ready) {
                    failInitial(
                        new Error(
                            `production worker ${String(workerId)} exited before listening (code ${String(code)}, signal ${String(signal)})`,
                        ),
                    );
                    return;
                }
                void spawnWorker(workerId, false).catch((e: unknown) => {
                    process.stdout.write(
                        pc.red(
                            `  x production worker ${String(workerId)} restart failed: ${String(e)}`,
                        ) + '\n',
                    );
                });
            });
            sendToWorker(worker, {
                toil: 'start',
                workerId,
                options: {
                    ...options,
                    threads: 1,
                    maxBufferedBodies:
                        options.maxBufferedBodies ??
                        bodyBudgetPerProcess(
                            runtimeServerOptions(options).max_body_length,
                            threads,
                        ),
                },
            });
        });

    try {
        await Promise.all(Array.from({ length: threads }, (_, i) => spawnWorker(i + 1, true)));
    } catch (e) {
        closing = true;
        await daemon?.close();
        await Promise.all([...workers.values()].map((worker) => stopWorker(worker)));
        throw e;
    }

    process.stdout.write(pc.dim(`  production threads: ${String(threads)} HTTP workers`) + '\n');

    return {
        port: paths.port,
        host: paths.host,
        wsPath: paths.wsPath,
        broadcast: (message: string): void => {
            for (const worker of workers.values()) {
                sendToWorker(worker, { toil: 'broadcast', message });
            }
        },
        clientCount: (): number => {
            let total = 0;
            for (const count of clientCounts.values()) total += count;
            return total;
        },
        close: async (): Promise<void> => {
            closing = true;
            await daemon?.close();
            await Promise.all([...workers.values()].map((worker) => stopWorker(worker)));
        },
    };
}

/**
 * Starts a built toil app. Requests are served in this order:
 * 1. concrete static files from `staticRoot`,
 * 2. wasm `handle()` for API/server routes,
 * 3. wasm `render()` + `_ssr` template assembly for SSR routes,
 * 4. SPA fallback to `index.html`.
 */
export async function startBuiltServer(options: BuiltServerOptions): Promise<RunningBuiltServer> {
    requireAuthSecrets([options.wasmFile, options.coldWasmFile]);
    enforceAuthSecrets(true);
    const threads = resolveThreadCount(options.threads);
    if (threads <= 1) return startBuiltServerSingle(options);
    return startThreadedBuiltServer(options, threads);
}
