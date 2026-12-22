/** When the self-host database writes its file: after every change, and never for a read. */
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    CollectionFamily,
    DbFunctionKind,
    __resetDbForTests,
    __setDbCatalogForTests,
    buildDatabaseImports,
    configureDbPersistence,
    freshDbState,
    persistDb,
} from '../src/devserver/db/index.js';

type Call = (...args: (number | bigint)[]) => number;

const CATALOG = {
    'App/docs': { family: CollectionFamily.Record },
    'App/names': { family: CollectionFamily.Unique },
    'App/pages': { family: CollectionFamily.View },
    'App/feed': { family: CollectionFamily.Events },
    'App/likes': { family: CollectionFamily.Counter },
    'App/rooms': { family: CollectionFamily.Membership },
    'App/seats': { family: CollectionFamily.Capacity },
};

let dir: string;
let file: string;

beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), 'toil-persist-'));
    file = join(dir, '.toil', 'devdata.json');
    __resetDbForTests();
    __setDbCatalogForTests(CATALOG);
    configureDbPersistence(file);
});
afterEach(() => {
    vi.restoreAllMocks();
    __resetDbForTests();
    fs.rmSync(dir, { recursive: true, force: true });
});

const KEY = 1024;
const VALUE = 2048;
const OTHER = 3072;
const IDEM = 4096;

function open(): { op: (name: string, ...args: (number | bigint)[]) => number; out: Buffer } {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const db = freshDbState();
    db.functionKind = DbFunctionKind.Job;
    const imports = buildDatabaseImports({ memory }, db) as Record<string, Call>;
    const buf = Buffer.from(memory.buffer);
    buf.write('k1', KEY);
    buf.write('v1', VALUE);
    buf.write('v2', OTHER);
    buf.fill(7, IDEM, IDEM + 16);
    return { op: (name, ...args) => imports[`data.${name}`](...args), out: buf };
}

function handle(session: ReturnType<typeof open>, name: string): number {
    session.out.write(name, 0);
    expect(session.op('resolve_collection', 0, name.length, 16)).toBe(0);
    return session.out.readUInt32LE(16);
}

/** Runs one operation as its own dispatch; returns its result and whether the file was written. */
function run(collection: string, name: string, ...args: (number | bigint)[]): [number, boolean] {
    const writes = vi.spyOn(fs, 'writeFileSync');
    const session = open();
    const result = session.op(name, handle(session, collection), ...args);
    persistDb();
    const wrote = writes.mock.calls.length > 0;
    writes.mockRestore();
    return [result, wrote];
}

const key = [KEY, 2] as const;
const value = [VALUE, 2] as const;

describe('self-host database persistence', () => {
    it('writes the file after every kind of change', () => {
        const changes: [string, string, ...(number | bigint)[]][] = [
            ['App/docs', 'create', ...key, ...value, IDEM],
            ['App/docs', 'patch', ...key, OTHER, 2, 0],
            ['App/docs', 'upsert', ...key, ...value, 0],
            ['App/docs', 'compare_exchange', ...key, ...value, OTHER, 2],
            ['App/docs', 'enqueue', ...key, ...value, IDEM],
            ['App/docs', 'compare_delete', ...key, ...value],
            ['App/docs', 'upsert', ...key, ...value, 0],
            ['App/docs', 'delete', ...key, 0],
            ['App/docs', 'upsert', ...key, ...value, 0],
            ['App/docs', 'get_delete', ...key, 0],
            ['App/names', 'unique_claim', ...key, ...value, 0],
            ['App/names', 'unique_release', ...key, ...value],
            ['App/pages', 'view_publish', ...key, ...value],
            ['App/pages', 'view_delete', ...key, 0],
            ['App/likes', 'counter_add', ...key, 3n, 0],
            ['App/feed', 'append', ...key, ...value, IDEM],
            ['App/feed', 'append_once', ...key, OTHER, 2, ...value],
            ['App/feed', 'events_redact', ...key, 1n, 0n],
            ['App/rooms', 'membership_add', ...key, ...value],
            ['App/rooms', 'membership_add', ...key, OTHER, 2],
            ['App/rooms', 'membership_remove', ...key, ...value],
            ['App/seats', 'capacity_set_total', ...key, 10n],
            ['App/seats', 'capacity_reserve', ...key, 1n, 60_000n, 0],
            ['App/seats', 'capacity_confirm', ...key, 1n],
            ['App/seats', 'capacity_reserve', ...key, 1n, 60_000n, 0],
            ['App/seats', 'capacity_cancel', ...key, 2n],
        ];
        let before = '';
        for (const [collection, name, ...args] of changes) {
            const [result, wrote] = run(collection, name, ...args);
            expect(result, name).toBeGreaterThanOrEqual(0);
            expect(wrote, `${collection} ${name}`).toBe(true);
            const after = fs.readFileSync(file, 'utf8');
            expect(after, `${collection} ${name}`).not.toBe(before);
            before = after;
        }
    });

    it('writes nothing for reads, replays and refused changes', () => {
        run('App/docs', 'create', ...key, ...value, IDEM);
        run('App/names', 'unique_claim', ...key, ...value, 0);
        run('App/feed', 'append_once', ...key, OTHER, 2, ...value);
        run('App/rooms', 'membership_add', ...key, ...value);
        const quiet: [string, string, ...(number | bigint)[]][] = [
            ['App/docs', 'get', ...key],
            ['App/docs', 'exists', ...key],
            ['App/docs', 'create', ...key, ...value, IDEM],
            ['App/docs', 'compare_exchange', ...key, OTHER, 2, ...value],
            ['App/docs', 'delete', OTHER, 2, 0],
            ['App/names', 'unique_lookup', ...key],
            ['App/names', 'unique_claim', ...key, ...value, 0],
            ['App/names', 'unique_release', ...key, OTHER, 2],
            ['App/feed', 'latest', ...key, 5],
            ['App/feed', 'append_once', ...key, OTHER, 2, ...value],
            ['App/likes', 'counter_get', ...key],
            ['App/rooms', 'membership_list', ...key, 5],
            ['App/rooms', 'membership_remove', ...key, OTHER, 2],
            ['App/seats', 'capacity_available', ...key],
            ['App/seats', 'capacity_reserve', ...key, 1n, 60_000n, 0],
            ['App/seats', 'capacity_confirm', ...key, 9n],
            ['App/seats', 'capacity_cancel', ...key, 9n],
        ];
        for (const [collection, name, ...args] of quiet)
            expect(run(collection, name, ...args)[1], `${collection} ${name}`).toBe(false);
    });

    it('keeps a failed save pending, reports it once and completes it on the next request', () => {
        run('App/docs', 'create', ...key, ...value, 0);
        const good = fs.readFileSync(file, 'utf8');
        const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
            throw new Error('disk full');
        });
        run('App/docs', 'upsert', ...key, OTHER, 2, 0);
        persistDb();
        expect(stderr).toHaveBeenCalledTimes(1);
        expect(String(stderr.mock.calls[0][0])).toContain('disk full');
        expect(fs.readFileSync(file, 'utf8')).toBe(good);
        rename.mockRestore();
        expect(run('App/docs', 'get', ...key)).toEqual([2, true]);
        expect(fs.readFileSync(file, 'utf8')).not.toBe(good);
        expect(run('App/docs', 'get', ...key)).toEqual([2, false]);
    });

    it('does not rewrite an unchanged file after a restart', () => {
        run('App/docs', 'create', ...key, ...value, 0);
        __resetDbForTests();
        __setDbCatalogForTests(CATALOG);
        configureDbPersistence(file);
        expect(run('App/docs', 'get', ...key)).toEqual([2, false]);
    });

    it('refuses to start on an unreadable file instead of replacing it', () => {
        fs.mkdirSync(join(dir, '.toil'), { recursive: true });
        fs.writeFileSync(file, '{"store":{"App/do');
        expect(() => {
            configureDbPersistence(file);
        }).toThrow('cannot be read');
        expect(fs.readFileSync(file, 'utf8')).toBe('{"store":{"App/do');
    });
});

it.skipIf(process.platform === 'win32')('keeps the database file readable by its owner only', () => {
    fs.mkdirSync(join(dir, '.toil'), { recursive: true });
    fs.writeFileSync(file, '{}', { mode: 0o644 });
    configureDbPersistence(file);
    expect(run('App/likes', 'counter_add', KEY, 2, 1n)[1]).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});
