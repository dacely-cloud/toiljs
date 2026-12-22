/** `toiljs start` must not run auth on the development secrets published in the package. */
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { enforceAuthSecrets, requireAuthSecrets } from '../src/devserver/config/auth-secrets.js';
import { clearEnvCache } from '../src/devserver/config/dotenv.js';
import { startBuiltServer } from '../src/devserver/production.js';
import { buildHostImports, freshDispatchState } from '../src/devserver/runtime/host.js';

const PUBLISHED_SESSION = 'toil-dev-insecure-session-secret-CHANGE-ME';
const PUBLISHED_KEM = 'ab'.repeat(2400);
const GOOD = {
    AUTH_SESSION_SECRET: '1f'.repeat(32),
    AUTH_OPRF_SEED: '2e'.repeat(32),
    AUTH_KEM_SK: '3d'.repeat(2400),
};
let dir: string;
let wasm: string;

const guest = (...strings: string[]): Buffer =>
    Buffer.concat(strings.map((text) => Buffer.from(text + '\0', 'utf16le')));
const secrets = (values: Readonly<Record<string, string>>, file = '.env.secrets'): void => {
    fs.writeFileSync(
        join(dir, file),
        Object.entries(values)
            .map(([key, value]) => `${key}=${value}\n`)
            .join(''),
    );
    clearEnvCache();
};
function refusal(): string {
    try {
        requireAuthSecrets([wasm, undefined, join(dir, 'missing.wasm')]);
    } catch (error) {
        return String(error);
    }
    return 'started';
}

beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), 'toil-secrets-'));
    wasm = join(dir, 'app.wasm');
    fs.writeFileSync(wasm, guest(...Object.keys(GOOD), PUBLISHED_SESSION, PUBLISHED_KEM));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    clearEnvCache();
});
afterEach(() => {
    vi.restoreAllMocks();
    clearEnvCache();
    enforceAuthSecrets(false);
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('production auth secrets', () => {
    it('says when account emails would link to whatever Host a request sends', () => {
        const printed = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        secrets(GOOD);
        fs.writeFileSync(wasm, guest('AUTH_REQUIRE_EMAIL_CONFIRMATION'));
        expect(refusal()).toBe('started');
        expect(printed).toHaveBeenCalledWith(expect.stringContaining('PUBLIC_BASE_URL'));
        printed.mockClear();
        secrets({ PUBLIC_BASE_URL: 'https://app.example' }, '.env');
        expect(refusal()).toBe('started');
        expect(printed).not.toHaveBeenCalled();
    });

    it('starts with its own secrets', () => {
        secrets(GOOD);
        expect(refusal()).toBe('started');
    });

    it('names every missing secret and how to create them', async () => {
        const message = refusal();
        for (const key of Object.keys(GOOD)) expect(message).toContain(`${key} is not set`);
        expect(message).toContain('toiljs generate auth');
        await expect(
            startBuiltServer({ root: dir, staticRoot: dir, wasmFile: wasm }),
        ).rejects.toThrow('Refusing to start');
    });

    it('refuses published and malformed values without printing them', () => {
        secrets({
            ...GOOD,
            AUTH_SESSION_SECRET: PUBLISHED_SESSION,
            AUTH_KEM_SK: PUBLISHED_KEM.toUpperCase(),
        });
        const published = refusal();
        expect(published).toContain('AUTH_SESSION_SECRET is a published value');
        expect(published).toContain('AUTH_KEM_SK is a published value');
        expect(published).not.toContain(PUBLISHED_SESSION);
        secrets({ ...GOOD, AUTH_KEM_SK: 'c0ffee' });
        expect(refusal()).toContain('AUTH_KEM_SK is not an ML-KEM-768 secret key');
        expect(refusal()).not.toContain('c0ffee');
    });

    it('explains a secret that was put in the wrong file', () => {
        secrets({ AUTH_OPRF_SEED: GOOD.AUTH_OPRF_SEED, AUTH_KEM_SK: GOOD.AUTH_KEM_SK });
        secrets({ AUTH_SESSION_SECRET: GOOD.AUTH_SESSION_SECRET }, '.env');
        expect(refusal()).toContain('AUTH_SESSION_SECRET is set as a plain variable');
    });

    it('reports a short live seed instead of forcing a change that would lock out every password', () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        secrets({ ...GOOD, AUTH_OPRF_SEED: 'short' });
        expect(refusal()).toBe('started');
        expect(String(stderr.mock.calls[0][0])).toContain('AUTH_OPRF_SEED is shorter');
    });

    it('does not ask an application that never uses auth', () => {
        fs.writeFileSync(wasm, guest('hello'));
        expect(refusal()).toBe('started');
    });

    it('fails a request that would use a published TwoFactor key', () => {
        vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const memory = new WebAssembly.Memory({ initial: 1 });
        const { env } = buildHostImports({ memory }, freshDispatchState());
        const length = Buffer.from(memory.buffer).write('AUTH_TWOFACTOR_SECRET', 0);
        const read = (): number =>
            (env.env_get_secure as (...args: number[]) => number)(0, length, 256, 256);
        expect(read()).toBe(-2);
        enforceAuthSecrets(true);
        expect(read).toThrow('AUTH_TWOFACTOR_SECRET is not set');
    });
});
