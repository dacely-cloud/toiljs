/**
 * Dev-mode response cache.
 *
 * Honors a tenant's `Toil-Cache-Control` directive (set via
 * `Response.cache()` / the `@cache(...)` decorator) exactly like the
 * production edge does in `toil-backend` (`executor::microcache`), so the
 * local `toiljs dev` server behaves the same as a deployed host.
 *
 * Per-process, keyed by `(host, method, path, body)` so a POST is cached
 * only on opt-in with its body in the key. Same safety rails as the edge:
 * an authenticated request (carrying `Cookie` / `Authorization`) is not
 * cached unless the directive sets `auth=1`, and then only for the same
 * credentials; only 2xx responses are
 * cached; a `Set-Cookie` response is never cached; the edge TTL is clamped
 * to {@link MAX_EDGE_MINUTES}; the control header is always stripped before
 * the response reaches the browser, and a `Cache-Control` is emitted for
 * the browser when requested.
 */

import { createHash } from 'node:crypto';

const CONTROL_HEADER = 'toil-cache-control';
const MAX_EDGE_MINUTES = 24 * 60;
const MAX_ENTRIES = 4096;

/** The cacheable shape of a dispatch result (a subset of `WasmDispatchResult`). */
export interface CacheableResult {
    readonly status: number;
    readonly headers: readonly (readonly [string, string])[];
    readonly body: Uint8Array;
    readonly sendfile: string | null;
}

interface Entry {
    readonly expiry: number;
    readonly result: CacheableResult;
}

interface Directive {
    readonly edgeMinutes: number;
    readonly browserSeconds: number;
    readonly privateScope: boolean;
    readonly allowAuth: boolean;
}

const store = new Map<string, Entry>();

/** Methods whose responses may be cached when a tenant marks them. */
function isCacheableMethod(method: string): boolean {
    switch (method.toUpperCase()) {
        case 'GET':
        case 'POST':
        case 'PUT':
        case 'PATCH':
        case 'DELETE':
            return true;
        default:
            return false;
    }
}

/** What a cached response belongs to. */
export interface CacheRequest {
    readonly host: string;
    readonly method: string;
    readonly path: string;
    readonly body: Uint8Array;
    /** From {@link requestCredentials}. */
    readonly credentials: string | null;
}

/** The `Cookie` and `Authorization` a request carries, or `null` when it has neither. */
export function requestCredentials(headers: readonly (readonly [string, string])[]): string | null {
    const sent = headers.filter(([name]) => /^(?:cookie|authorization)$/i.test(name));
    return sent.length === 0 ? null : JSON.stringify(sent);
}

function keyOf(request: CacheRequest, credentials: string | null): string {
    return createHash('sha256')
        .update(
            JSON.stringify([request.host, request.method.toUpperCase(), request.path, credentials]),
        )
        .update(request.body)
        .digest('base64');
}

function fresh(key: string): CacheableResult | null {
    const entry = store.get(key);
    if (entry === undefined) return null;
    if (entry.expiry > Date.now()) return entry.result;
    store.delete(key);
    return null;
}

/** Parse a `Toil-Cache-Control` value, or `null` if it carries no recognized directive. */
function parseDirective(value: string): Directive | null {
    let edgeMinutes = 0;
    let browserSeconds = 0;
    let privateScope = false;
    let allowAuth = false;
    let any = false;
    for (const part of value.split(';')) {
        const trimmed = part.trim();
        if (trimmed.length === 0) continue;
        const eq = trimmed.indexOf('=');
        const k = (eq === -1 ? trimmed : trimmed.slice(0, eq)).trim().toLowerCase();
        const v = (eq === -1 ? '' : trimmed.slice(eq + 1)).trim();
        switch (k) {
            case 'edge':
                edgeMinutes = Number.parseInt(v, 10) || 0;
                any = true;
                break;
            case 'browser':
                browserSeconds = Number.parseInt(v, 10) || 0;
                any = true;
                break;
            case 'scope':
                privateScope = v.toLowerCase() === 'private';
                any = true;
                break;
            case 'auth':
                allowAuth = v === '1' || v.toLowerCase() === 'true';
                any = true;
                break;
            default:
                break;
        }
    }
    return any ? { edgeMinutes, browserSeconds, privateScope, allowAuth } : null;
}

/**
 * A fresh cached response, or `null`. A signed-in request may get the anonymous copy, or one
 * cached with `auth=1` for exactly its own credentials.
 */
export function lookupCache(request: CacheRequest): CacheableResult | null {
    if (store.size === 0 || !isCacheableMethod(request.method)) return null;
    const own = fresh(keyOf(request, request.credentials));
    if (own !== null || request.credentials === null) return own;
    return fresh(keyOf(request, null));
}

/**
 * Apply the tenant's `Toil-Cache-Control` directive to a freshly computed
 * result: strip the control header, emit the browser `Cache-Control`, and
 * edge-cache the result when eligible. Returns the result to actually send
 * (always without the control header).
 */
export function applyCacheRule(request: CacheRequest, result: CacheableResult): CacheableResult {
    const hasAuth = request.credentials !== null;
    // Strip every control header; keep the first directive value.
    let directiveValue: string | null = null;
    const kept: (readonly [string, string])[] = [];
    for (const header of result.headers) {
        if (header[0].toLowerCase() === CONTROL_HEADER) {
            if (directiveValue === null) directiveValue = header[1];
            continue;
        }
        kept.push(header);
    }

    const directive = directiveValue === null ? null : parseDirective(directiveValue);
    if (directive === null) {
        // No (valid) directive: return as-is. If a bare control header was
        // present it has still been stripped above.
        return directiveValue === null ? result : { ...result, headers: kept };
    }

    // Browser Cache-Control. Force `private` for an authed request unless
    // the tenant explicitly allowed auth caching.
    let headers: readonly (readonly [string, string])[] = kept;
    if (directive.browserSeconds > 0) {
        const priv = directive.privateScope || (hasAuth && !directive.allowAuth);
        const scope = priv ? 'private' : 'public';
        const value = `${scope}, max-age=${directive.browserSeconds.toString()}`;
        headers = [
            ...kept.filter(([name]) => name.toLowerCase() !== 'cache-control'),
            ['cache-control', value] as readonly [string, string],
        ];
    }

    const finalized: CacheableResult = {
        status: result.status,
        headers,
        body: result.body,
        sendfile: result.sendfile,
    };

    // Edge-cache eligibility (mirrors the host exactly).
    const statusOk = result.status >= 200 && result.status < 300;
    const authOk = !hasAuth || directive.allowAuth;
    const hasSetCookie = headers.some(([name]) => name.toLowerCase() === 'set-cookie');
    if (
        directive.edgeMinutes > 0 &&
        statusOk &&
        authOk &&
        !hasSetCookie &&
        result.sendfile === null
    ) {
        const minutes = Math.min(directive.edgeMinutes, MAX_EDGE_MINUTES);
        if (store.size >= MAX_ENTRIES) {
            const now = Date.now();
            for (const [k, e] of store) if (e.expiry <= now) store.delete(k);
            if (store.size >= MAX_ENTRIES) store.clear();
        }
        store.set(keyOf(request, request.credentials), {
            expiry: Date.now() + minutes * 60_000,
            // Clone the body so the cached copy is independent of the buffer.
            result: {
                status: finalized.status,
                headers,
                body: Uint8Array.from(finalized.body),
                sendfile: null,
            },
        });
    }

    return finalized;
}
