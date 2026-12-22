import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { isDevToolRequest, projectSourceFile } from '../src/compiler/dev-access.js';
import { isLoopback } from '../src/devserver/http/client-address.js';

const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'toil-dev-access-')));
const root = join(base, 'app');
const write = (file: string): string => {
    const path = join(base, file);
    fs.mkdirSync(join(path, '..'), { recursive: true });
    fs.writeFileSync(path, 'x');
    return path;
};
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe('dev toolbar endpoints', () => {
    it('reads the source of a page and nothing else in the project', () => {
        const page = write('app/client/routes/index.tsx');
        expect(projectSourceFile(root, page)).toBe(page);
        for (const file of [
            'app/.env.secrets',
            'app/.env.ts',
            'app/.toil/devdata.json',
            'app/.toil/routes.ts',
            'app/server.key',
            'app/data.json',
            'app/node_modules/x/index.js',
            'app-other/index.ts',
        ])
            expect(projectSourceFile(root, write(file)), file).toBeNull();
        fs.symlinkSync(join(root, '.env.secrets'), join(root, 'client/leak.ts'));
        fs.symlinkSync(join(base, 'app-other/index.ts'), join(root, 'client/out.ts'));
        for (const file of [
            join(root, 'client/leak.ts'),
            join(root, 'client/out.ts'),
            join(root, 'client/../../app-other/index.ts'),
            join(root, 'client'),
            join(root, 'missing.ts'),
            null,
        ])
            expect(projectSourceFile(root, file)).toBeNull();
    });

    it('answers this machine and not a site that points its own name at it', () => {
        const ask = (host: string, site?: string, allowed?: true | string[]): boolean =>
            isDevToolRequest(
                { host, ...(site === undefined ? {} : { 'sec-fetch-site': site }) },
                allowed,
            );
        for (const host of [
            'localhost:3000',
            'app.localhost',
            '127.0.0.1:3000',
            '[::1]:3000',
            '192.168.1.5:3000',
        ])
            expect(ask(host, 'same-origin'), host).toBe(true);
        expect(ask('attacker.example:3000', 'same-origin')).toBe(false);
        expect(ask('attacker.example')).toBe(false);
        expect(ask('dev.example:3000', 'same-origin', ['.example'])).toBe(true);
        expect(ask('dev.example', 'same-origin', true)).toBe(true);
        expect(ask('localhost:3000', 'cross-site')).toBe(false);
        expect(ask('localhost:3000', 'same-site', true)).toBe(false);
    });

    it('knows a loopback peer', () => {
        expect(
            ['127.0.0.1', '::1', '::ffff:127.0.0.1', '0000:0000:0000:0000:0000:ffff:7f00:0001'].map(
                isLoopback,
            ),
        ).toEqual([true, true, true, true]);
        expect(['192.168.1.5', '::ffff:10.0.0.1', '', 'fe80::1'].map(isLoopback)).toEqual([
            false,
            false,
            false,
            false,
        ]);
    });
});
