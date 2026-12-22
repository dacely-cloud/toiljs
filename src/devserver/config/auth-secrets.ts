/**
 * The authentication secrets a server guest falls back to a PUBLISHED development value
 * for (`server/globals/auth.ts`, `twofactor.ts`), so `toiljs dev` runs with zero config.
 * `toiljs start` refuses that fallback: anyone can read the value off npm.
 */
import fs from 'node:fs';

import { devEnvGet, devEnvGetSecure } from './env.js';

/** Secret name -> what an attacker gains from the published value. */
const PUBLISHED_FALLBACKS: Readonly<Record<string, string>> = {
    AUTH_SESSION_SECRET:
        'session cookies will be signed with a PUBLISHED key, so anyone can forge one and skip login',
    AUTH_OPRF_SEED: 'the password OPRF seed will be the published dev value',
    AUTH_KEM_SK: 'the server ML-KEM secret key will be the published dev value',
    AUTH_TWOFACTOR_SECRET: 'emailed TwoFactor codes can be forged with a published key',
};

/** Checked before start. A TwoFactor secret may also be set in code, so it is checked on use. */
const REQUIRED_AT_START = ['AUTH_SESSION_SECRET', 'AUTH_OPRF_SEED', 'AUTH_KEM_SK'] as const;

/** Below this a secret can be guessed offline. Reported only: replacing a live OPRF seed locks out every password. */
const MIN_SECRET_LENGTH = 32;

const warned = new Set<string>();
let enforced = false;

/** Development keeps the fallbacks; production fails the request that would use one. */
export function enforceAuthSecrets(value: boolean): void {
    enforced = value;
}

/** Called when the guest asks for a secret that is not set. */
export function reportMissingSecret(key: string): void {
    if (!Object.hasOwn(PUBLISHED_FALLBACKS, key)) return;
    if (enforced)
        throw new Error(`${key} is not set in .env.secrets and has no safe default in production`);
    if (warned.has(key)) return;
    warned.add(key);
    process.stdout.write(
        `  ⚠ ${key} is not set: ${PUBLISHED_FALLBACKS[key]}. ` +
            `Fine for local dev, but a deployed node MUST set it in .env.secrets (or on your deploy target). ` +
            `Generate one: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"\n`,
    );
}

function problemWith(key: string, value: string | null, guest: Buffer): string | null {
    if (value === null || value.trim() === '')
        return devEnvGet(key) === null
            ? 'is not set'
            : 'is set as a plain variable; move it to .env.secrets';
    // The guest carries its published fallbacks, so a value found in it is not a secret.
    // A short one could match by chance; it is reported as guessable instead.
    if (
        value.length >= MIN_SECRET_LENGTH &&
        (guest.includes(value, 0, 'utf16le') || guest.includes(value.toLowerCase(), 0, 'utf16le'))
    )
        return 'is a published value';
    if (key === 'AUTH_KEM_SK' && !/^[0-9a-f]{4800}$/i.test(value))
        return 'is not an ML-KEM-768 secret key (4800 hex characters)';
    return null;
}

/**
 * Throws when a built server guest uses auth without its own secrets. Which secrets it
 * needs is read from the compiled files, so an app that never uses auth is not asked.
 * Messages name variables, never values.
 */
export function requireAuthSecrets(wasmFiles: readonly (string | undefined)[]): void {
    const guest = Buffer.concat(
        wasmFiles
            .filter((file) => file !== undefined)
            .filter((file) => fs.existsSync(file))
            .map((file) => fs.readFileSync(file)),
    );
    const problems: string[] = [];
    for (const key of REQUIRED_AT_START) {
        if (!guest.includes(key, 0, 'utf16le')) continue;
        const value = devEnvGetSecure(key);
        const problem = problemWith(key, value, guest);
        if (problem !== null) problems.push(`${key} ${problem}`);
        else if (value !== null && value.length < MIN_SECRET_LENGTH)
            process.stderr.write(
                `  ⚠ ${key} is shorter than ${String(MIN_SECRET_LENGTH)} characters and can be guessed\n`,
            );
    }
    if (
        guest.includes('AUTH_REQUIRE_EMAIL_CONFIRMATION', 0, 'utf16le') &&
        (devEnvGet('PUBLIC_BASE_URL') ?? '') === ''
    )
        process.stderr.write(
            '  ⚠ PUBLIC_BASE_URL is not set: links in account emails use the Host header each ' +
                'request sends. Set it in .env to the address of your site.\n',
        );
    if (problems.length > 0)
        throw new Error(
            `Refusing to start: ${problems.join('; ')}. With these, anyone could sign in as any user. ` +
                'Run `toiljs generate auth` to create the missing secrets in .env.secrets.',
        );
}
