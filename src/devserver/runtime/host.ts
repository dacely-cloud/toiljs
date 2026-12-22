import { buildBase64Imports } from './base64.js';
import { googleVerifyImport } from './google.js';
import { visitorKey } from '../http/client-address.js';
import { sanitizeServerLog } from './logging.js';
import { buildImageImports, freshImageState, type ImageDevState } from '../images/index.js';
/**
 * The host import surface the dev server exposes to the guest, mirroring the
 * functions the production edge (`toil-backend/src/wasm/host/imports.rs`)
 * registers under the `env` namespace:
 *
 *   - `abort(msg, file, line, col)`   ToilScript panic hook; raises a trap
 *   - `set_status(code)`              imperative status (clamped to [100, 599])
 *   - `set_header(nPtr, nLen, vPtr, vLen)`  imperative response header
 *   - `respond_file(pathPtr, pathLen)`      stream a file as the response body
 *   - `thread_spawn(startArg)`        fail-closed stub, always -1 (no threading in dev)
 *
 * The ToilScript runtime returns status + headers in-band via the response
 * envelope, so a toiljs guest today only imports `abort`; the imperative
 * functions are provided for parity with the edge and apply on top of the
 * envelope (a `set_status` wins over the envelope status, `set_header` values
 * are appended). Extra keys in the import object are ignored by
 * `WebAssembly.Instance`, so offering the full surface costs nothing.
 */

import { devEnvGet, devEnvGetSecure } from '../config/env.js';
import { ratelimitCheck } from '../config/ratelimit.js';
import { buildAnalyticsImports } from '../analytics/index.js';
import { buildDatabaseImports, type DbDevState, freshDbState } from '../db/index.js';
import {
    EmailStatus,
    EmailVisibility,
    emailVisibility,
    getEmailService,
    maskRecipient,
    recordSentEmail,
} from '../email/index.js';
import { renderEmailConsole } from '../email/console.js';
import { type ParsedEmail, parseEmailBlob } from '../email/wire.js';
import { buildCryptoImports, type CryptoState, freshCryptoState } from './crypto.js';

/** Limits identical to the edge's `set_header` / `respond_file` bounds. */
const MAX_TOTAL_HEADERS_BYTES = 64 * 1024;
const MAX_HEADER_NAME_LEN = 256;
const MAX_HEADER_VALUE_LEN = 8192;
const MAX_PATH_LEN = 4096;

/** RFC 9110 tchar token, the only bytes allowed in a header name. */
const TCHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** A guest `abort()` (ToilScript assert/bounds-check failure), surfaced as a trap. */
export class WasmAbortError extends Error {
    constructor(message: string, fileName: string, line: number, column: number) {
        super(
            `wasm aborted: ${message || '<no message>'}` +
                (fileName ? ` at ${fileName}:${String(line)}:${String(column)}` : ''),
        );
        this.name = 'WasmAbortError';
    }
}

/** Per-dispatch state the imperative host imports write into. */
export interface DispatchState {
    /** Status from `set_status`, or `null` when the guest never called it. */
    status: number | null;
    /** Headers accumulated by `set_header`, in call order. */
    headers: [string, string][];
    /** Total header bytes so far (cap: {@link MAX_TOTAL_HEADERS_BYTES}). */
    headerBytes: number;
    /** File path from `respond_file`, or `null`; when set, the envelope body is ignored. */
    sendfile: string | null;
    /** The connecting client's IP for `client_ip` (the edge uses the socket peer);
     *  set per dispatch from the Node request's `socket.remoteAddress`, '' if unknown. */
    clientIp: string;
    /** Per-dispatch Web Crypto keystore + result scratch (mirrors the edge). */
    crypto: CryptoState;
    /** Per-dispatch ToilDB state: resolved collection handles + result stash. */
    db: DbDevState;
    images: ImageDevState;
}

/** A fresh, zeroed per-dispatch state (the edge resets the same way before each request). */
export function freshDispatchState(): DispatchState {
    return {
        status: null,
        headers: [],
        headerBytes: 0,
        sendfile: null,
        clientIp: '',
        crypto: freshCryptoState(),
        db: freshDbState(),
        images: freshImageState(),
    };
}

/**
 * Late-bound memory holder: the import object must exist before the instance
 * (and therefore its exported memory) does, so the host functions read through
 * this indirection. The module loader fills it in right after instantiation.
 */
export interface MemoryRef {
    memory: WebAssembly.Memory | null;
    /** Emit guest logs. Dev/test hosts default to true; production passes false unless enabled. */
    logging?: boolean;
    /** Optional per-instance clock; never changes the process clock. */
    now?: () => number;
}

function mem(ref: MemoryRef): Buffer {
    if (!ref.memory) throw new Error('host import called before memory was bound');
    return Buffer.from(ref.memory.buffer);
}

/** Bounds-checked byte read out of guest linear memory. */
export function readBytes(ref: MemoryRef, ptr: number, len: number): Buffer {
    const m = mem(ref);
    if (ptr < 0 || len < 0 || ptr + len > m.length)
        throw new Error(`host import read out of bounds: ptr=${String(ptr)} len=${String(len)}`);
    return m.subarray(ptr, ptr + len);
}

/**
 * Bounds-checked write of a variable-length result into a guest out-buffer, with
 * the edge's inline-drain return protocol: the byte length on success, or `-1`
 * (STATUS_TOO_SMALL) when `outCap` is too small (the guest retries with a bigger
 * buffer).
 */
export function writeBytesOut(
    ref: MemoryRef,
    bytes: Buffer,
    outPtr: number,
    outCap: number,
): number {
    if (bytes.length > outCap) return -1; // TOO_SMALL
    const m = mem(ref);
    if (outPtr < 0 || outPtr + bytes.length > m.length)
        throw new Error('host import write out of bounds');
    bytes.copy(m, outPtr);
    return bytes.length;
}

/**
 * Read a ToilScript string (UTF-16LE payload, byte length in the u32 at
 * `ptr - 4`). Used by `abort`, whose pointers reference string objects rather
 * than raw byte ranges. A null pointer yields ''.
 */
function readGuestString(ref: MemoryRef, ptr: number): string {
    if (ptr === 0) return '';
    const m = mem(ref);
    if (ptr < 4 || ptr > m.length) return '';
    const byteLen = m.readUInt32LE(ptr - 4);
    if (ptr + byteLen > m.length) return '';
    return m.toString('utf16le', ptr, ptr + byteLen);
}

/**
 * Framework auth secrets that, when unset, SILENTLY fall back to a published,
 * well-known dev default inside the guest (see `server/globals/auth.ts`). Reading
 * one that is absent means the wasm is about to sign sessions / derive keys under
 * a value anyone can read off npm, so we surface it. Harmless for local dev; a
 * deployed node MUST set these out of band (`.env.secrets` / the dashboard).
 */
const INSECURE_DEFAULT_SECRETS: Record<string, string> = {
    AUTH_SESSION_SECRET:
        'session cookies will be signed with a PUBLISHED key, so anyone can forge one and skip login',
    AUTH_OPRF_SEED: 'the password OPRF seed will be the published dev value',
    AUTH_KEM_SK: 'the server ML-KEM secret key will be the published dev value',
};

/** Warned-once set, keyed by secret name, so a hot path cannot spam the log. */
const warnedInsecureSecrets = new Set<string>();

/** Warn (once per process) that an absent framework secret falls back to a public default. */
function warnInsecureSecretFallback(key: string): void {
    if (warnedInsecureSecrets.has(key)) return;
    warnedInsecureSecrets.add(key);
    process.stdout.write(
        `  ⚠ ${key} is not set: ${INSECURE_DEFAULT_SECRETS[key]}. ` +
            `Fine for local dev, but a deployed node MUST set it in .env.secrets (or on your deploy target). ` +
            `Generate one: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"\n`,
    );
}

/**
 * Resolve one `Environment.get`/`getSecure` lookup against the dev env source
 * and write it into the guest buffer, with the edge's return protocol: the value
 * byte length (`0` = present-but-empty), `-1` if `outCap` is too small (the guest
 * retries with a bigger buffer), `-2` if the key is absent.
 */
function envLookup(
    ref: MemoryRef,
    keyPtr: number,
    keyLen: number,
    outPtr: number,
    outCap: number,
    secure: boolean,
): number {
    const key = readBytes(ref, keyPtr, keyLen).toString('utf8');
    const val = secure ? devEnvGetSecure(key) : devEnvGet(key);
    if (val === null) {
        if (secure && key in INSECURE_DEFAULT_SECRETS) warnInsecureSecretFallback(key);
        return -2; // ABSENT
    }
    const bytes = Buffer.from(val, 'utf8');
    if (bytes.length > outCap) return -1; // TOO_SMALL
    const m = mem(ref);
    if (outPtr < 0 || outPtr + bytes.length > m.length)
        throw new Error('env_get write out of bounds');
    bytes.copy(m, outPtr);
    return bytes.length;
}

/**
 * `env::email_send` / `env::email_send_detached` in dev: the FULL email pipeline
 * (./email) — parse + recipient validation + dedup + per-min/day budget +
 * per-recipient cap run SYNCHRONOUSLY (exact status: BadRecipient/Deduped/Budget/
 * RecipientCapped), then the real provider send is FIRE-AND-FORGET (a sync wasm
 * import can't await it), so the guest gets `Sent` optimistically and the true
 * outcome is logged. Unconfigured email stays a log-only mock returning `Sent`.
 *
 * The dev path already fires-and-forgets, so the SUSPENDING `email_send` and the
 * NON-SUSPENDING `email_send_detached` map to the exact same behaviour here (both
 * return immediately). BOTH feed the `__sentEmails` capture seam, so the email
 * confirm/reset tests find their tokens whichever import the guest used. Mirrors
 * the edge's `email_send_import.rs`.
 */
/** Render the dev EMAIL EMULATOR box (from the HTML) so confirm/reset/2FA flows are
 *  testable without a real inbox. Only `toiljs dev` turns this on. */
function previewDevEmail(parsed: ParsedEmail, status: string): void {
    if (emailVisibility() !== EmailVisibility.Console) return;
    process.stdout.write(renderEmailConsole(parsed, status) + '\n');
}

/** One line per send. A production log gets the purpose and a masked recipient only. */
function logEmailSend(message: ParsedEmail | null, outcome: string): void {
    const line =
        emailVisibility() === EmailVisibility.Private
            ? `  ✉ email ${sanitizeServerLog(message?.purpose ?? 'unreadable')} -> ${sanitizeServerLog(maskRecipient(message?.to ?? ''))} (${outcome})`
            : `  ✉ dev email_send -> ${message?.to ?? '<unparsed>'} (${outcome})`;
    process.stdout.write(line + '\n');
}

function devEmailSend(ref: MemoryRef, reqPtr: number, reqLen: number): number {
    const raw = readBytes(ref, reqPtr, reqLen);
    const svc = getEmailService();
    if (svc === null) {
        const parsed = parseEmailBlob(raw);
        if (parsed !== null) recordSentEmail(parsed); // dev test seam
        logEmailSend(parsed, 'no email config; not sent');
        // Draw the email so the flow is testable with no mailer configured.
        if (parsed !== null) previewDevEmail(parsed, 'not sent · no provider');
        return EmailStatus.Sent;
    }
    const { status, parsed } = svc.prepare(raw);
    if (parsed === null) {
        // The real send was skipped (bad recipient / deduped / budget / cap), but in
        // DEV still draw the email so its link/code stays testable. Not recorded to
        // the test seam (that tracks accepted sends only).
        const skipped = parseEmailBlob(raw);
        logEmailSend(skipped, EmailStatus[status]);
        if (skipped !== null) previewDevEmail(skipped, EmailStatus[status]);
        return status;
    }
    recordSentEmail(parsed); // dev test seam
    previewDevEmail(parsed, 'delivering via provider'); // shown even with a real provider
    void svc
        .deliver(parsed)
        .then((s) => {
            logEmailSend(parsed, s === EmailStatus.Sent ? 'sent' : EmailStatus[s]);
        })
        .catch((e: unknown) => {
            // A provider error can quote the message it refused.
            const detail = emailVisibility() === EmailVisibility.Private ? '' : `: ${String(e)}`;
            logEmailSend(parsed, `error${detail}`);
        });
    return EmailStatus.Sent; // optimistic; sync wasm can't await the send
}

/**
 * The portion of the `env.*` request surface that is SHARED by the daemon (cold)
 * box: panic hook, `Environment.get`/`getSecure`, `email_send`, `thread_spawn`,
 * and `Date.now`. It deliberately EXCLUDES the response/stream functions a cold
 * box must not have (`set_status`/`set_header`/`respond_file`/`client_ip`/
 * `ratelimit_check`), which stay in {@link buildHostImports}. None of these read
 * the per-dispatch response state, so they need only `ref`. The crypto and DB
 * namespaces are spread on top by each box's loader (they carry their own state).
 */
function buildLogImports(
    ref: MemoryRef,
    db: DbDevState,
): Record<string, (...a: never[]) => unknown> {
    return {
        server_log: (level: number, ptr: number, len: number): number => {
            if (!Number.isInteger(level) || level < 0 || level > 2 || len < 0 || len > 4096)
                throw new Error(
                    'server_log: level must be 0..2 and message at most 4096 UTF-8 bytes',
                );
            const message = new TextDecoder('utf-8', { fatal: true }).decode(
                readBytes(ref, ptr, len),
            );
            if (ref.logging === false) return 0;
            if (db.logMessages >= 32) return 0;
            db.logMessages++;
            const write = level === 0 ? console.info : level === 1 ? console.warn : console.error;
            write('[toil guest]', sanitizeServerLog(message));
            return 1;
        },
    };
}

export function buildEnvImports(
    ref: MemoryRef,
    _state: { crypto: CryptoState; db: DbDevState; images: ImageDevState },
): Record<string, (...a: never[]) => unknown> {
    return {
        ...buildBase64Imports(ref),
        ...buildLogImports(ref, _state.db),
        ...buildImageImports(ref, _state.images, () => _state.db.functionKind),
        abort: (msgPtr: number, filePtr: number, line: number, col: number): void => {
            throw new WasmAbortError(
                readGuestString(ref, msgPtr),
                readGuestString(ref, filePtr),
                line,
                col,
            );
        },

        // `Environment.get` / `getSecure`: copy one tenant env value into the
        // guest buffer. Returns the byte length (0 = present-but-empty), -1 if
        // the buffer is too small (the guest retries bigger), -2 if absent.
        env_get: (keyPtr: number, keyLen: number, outPtr: number, outCap: number): number =>
            envLookup(ref, keyPtr, keyLen, outPtr, outCap, false),
        env_get_secure: (keyPtr: number, keyLen: number, outPtr: number, outCap: number): number =>
            envLookup(ref, keyPtr, keyLen, outPtr, outCap, true),

        thread_spawn: (_startArg: number): number => -1,

        // `Date.now()` -> wall-clock milliseconds, matching the edge host.
        'Date.now': (): bigint => BigInt(ref.now?.() ?? Date.now()),

        // `env::email_send` / `email_send_detached`: the FULL email pipeline in
        // dev. A daemon may send mail, so this stays in the shared subset (00 B2 /
        // doc 08 AN-8). Both map to the same fire-and-forget dev path.
        google_verify: (tp: number, tl: number, ap: number, al: number, np: number, nl: number, out: number, cap: number): number => googleVerifyImport(ref, tp, tl, ap, al, np, nl, out, cap),
        email_send: (reqPtr: number, reqLen: number): number => devEmailSend(ref, reqPtr, reqLen),
        email_send_detached: (reqPtr: number, reqLen: number): number =>
            devEmailSend(ref, reqPtr, reqLen),
    };
}

/**
 * Build the `env` import object for one instance. `state` collects what the
 * imperative imports produce during a dispatch; bind a fresh state per request.
 */
export function buildHostImports(ref: MemoryRef, state: DispatchState): WebAssembly.Imports {
    return {
        env: {
            ...buildBase64Imports(ref),
            ...buildLogImports(ref, state.db),
            ...buildImageImports(ref, state.images, () => state.db.functionKind),
            abort: (msgPtr: number, filePtr: number, line: number, col: number): void => {
                throw new WasmAbortError(
                    readGuestString(ref, msgPtr),
                    readGuestString(ref, filePtr),
                    line,
                    col,
                );
            },

            set_status: (code: number): void => {
                state.status = code >= 100 && code <= 599 ? code : 500;
            },

            set_header: (
                namePtr: number,
                nameLen: number,
                valPtr: number,
                valLen: number,
            ): void => {
                if (nameLen > MAX_HEADER_NAME_LEN)
                    throw new Error(`header name too long: ${String(nameLen)} bytes`);
                if (valLen > MAX_HEADER_VALUE_LEN)
                    throw new Error(`header value too long: ${String(valLen)} bytes`);
                if (state.headerBytes + nameLen + valLen > MAX_TOTAL_HEADERS_BYTES)
                    throw new Error('total response headers exceed 64 KiB');
                const name = readBytes(ref, namePtr, nameLen).toString('utf8');
                const value = readBytes(ref, valPtr, valLen).toString('utf8');
                if (!TCHAR.test(name)) throw new Error(`invalid header name: ${name}`);
                if (/[\r\n]/.test(value)) throw new Error('header value contains CR/LF');
                state.headers.push([name, value]);
                state.headerBytes += nameLen + valLen;
            },

            respond_file: (pathPtr: number, pathLen: number): void => {
                if (pathLen > MAX_PATH_LEN)
                    throw new Error(`respond_file path too long: ${String(pathLen)} bytes`);
                state.sendfile = readBytes(ref, pathPtr, pathLen).toString('utf8');
            },

            // Write the client's IP (set per dispatch from the connection's
            // remote address) into the guest buffer. Returns the byte length,
            // 0 if unknown, -1 if the buffer is too small. Mirrors the edge's
            // `client_ip_import.rs`.
            client_ip: (outPtr: number, cap: number): number => {
                const ip = state.clientIp;
                if (ip.length === 0) return 0;
                const bytes = Buffer.from(ip, 'utf8');
                if (bytes.length > cap) return -1;
                const m = mem(ref);
                if (outPtr < 0 || outPtr + bytes.length > m.length)
                    throw new Error('client_ip write out of bounds');
                bytes.copy(m, outPtr);
                return bytes.length;
            },

            // `@ratelimit` decorator hook. Accounts one event for this request
            // against the dev limiter, keyed on the explicit guest key when
            // given (`keyLen > 0`), else the client IP. Returns the remaining
            // budget (>= 0, allowed) or a negative `Retry-After` in seconds
            // (denied). Mirrors the edge's `ratelimit_check_import.rs`.
            ratelimit_check: (
                routeId: number,
                strategy: number,
                limit: number,
                window: number,
                keyPtr: number,
                keyLen: number,
            ): number => {
                const identity =
                    keyLen > 0
                        ? readBytes(ref, keyPtr, keyLen).toString('utf8')
                        : visitorKey(state.clientIp) || '0';
                const d = ratelimitCheck(routeId, strategy, limit, window, identity, Date.now());
                return d.allowed ? 1 : -Math.max(1, d.retryAfterSecs);
            },

            // `env::email_send` (suspending on the edge) / `email_send_detached`
            // (non-suspending on the edge): the FULL dev email pipeline. Both map
            // to the same fire-and-forget dev path (a sync wasm import can't await
            // the provider send), and BOTH feed `__sentEmails`. See devEmailSend.
            google_verify: (tp: number, tl: number, ap: number, al: number, np: number, nl: number, out: number, cap: number): number => googleVerifyImport(ref, tp, tl, ap, al, np, nl, out, cap),
            email_send: (reqPtr: number, reqLen: number): number =>
                devEmailSend(ref, reqPtr, reqLen),
            email_send_detached: (reqPtr: number, reqLen: number): number =>
                devEmailSend(ref, reqPtr, reqLen),

            // `Environment.get` / `getSecure`: copy one tenant env value into the
            // guest buffer. Returns the byte length (0 = present-but-empty), -1 if
            // the buffer is too small (the guest retries bigger), -2 if absent.
            // Disjoint buckets: `env_get` reads vars, `env_get_secure` reads
            // secrets. Mirrors the edge's `env_get_import.rs`; the dev source is
            // `.env` (+ process.env vars) and `.env.secrets` (see ./env.ts).
            env_get: (keyPtr: number, keyLen: number, outPtr: number, outCap: number): number =>
                envLookup(ref, keyPtr, keyLen, outPtr, outCap, false),
            env_get_secure: (
                keyPtr: number,
                keyLen: number,
                outPtr: number,
                outCap: number,
            ): number => envLookup(ref, keyPtr, keyLen, outPtr, outCap, true),

            thread_spawn: (_startArg: number): number => -1,

            // `Date.now()` -> wall-clock milliseconds, matching the edge host.
            // The guest divides by 1000 for Unix seconds (sessions, challenges).
            'Date.now': (): bigint => BigInt(ref.now?.() ?? Date.now()),

            // Web Crypto host functions (`env.crypto.*`), backed by Node's
            // `crypto`. The dev server skips metering, so these charge nothing.
            ...buildCryptoImports(ref, state.crypto),

            // `env::data.*`: the ToilDB data API, emulated in process (see
            // ./database.ts). Backs the auth example's accounts + login
            // challenges so register/login spans requests under `toiljs dev`;
            // the production edge backs the SAME imports with persistent ToilDB.
            ...buildDatabaseImports(ref, state.db),

            // `env.analytics_read`: the per-domain analytics import, emulated in process (see
            // ../analytics/index.js). Stashes a sample TenantStats frame into the same `db.lastResult`
            // the data.* ops use; the production edge backs it with the real metering counters.
            ...buildAnalyticsImports(ref, state.db),
        },
    };
}
