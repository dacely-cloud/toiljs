/**
 * Dev-server rate limiter: a single-process mirror of the edge's
 * `toil-backend/src/ratelimit.rs` strategies, so a tenant using the
 * `@ratelimit(...)` decorator behaves the same under `toiljs dev` as on the
 * edge. The edge runs an EXACT limiter shared across 14 workers; dev is one
 * process, so a plain module-level registry is already "global".
 *
 * State lives here (module scope), NOT in the per-request DispatchState, because
 * a limiter must persist across requests (the dev server builds a fresh wasm
 * instance per request, exactly like the edge pools).
 */
import { ExpiringMap } from './expiring-map.js';

/** Mirror of the host's strategy tags (`Strategy` in `ratelimit.rs`). */
export const STRATEGY_FIXED = 0;
export const STRATEGY_SLIDING = 1;
export const STRATEGY_TOKEN_BUCKET = 2;
export const STRATEGY_TRAILING = 3;

interface KeyState {
    /** Token bucket: tokens * 1000 (sub-token refill without floats). */
    tokensMilli: number;
    /** Window strategies: aligned index of the current bucket. */
    window: number;
    cur: number;
    prev: number;
    lastMs: number;
    events?: number[];
    first?: number;
}

interface RouteLimiter {
    strategy: number;
    /** `limit`/`window_secs` for windows; `burst`/`refill_per_sec` for the bucket. */
    a: number;
    b: number;
    keys: ExpiringMap<KeyState>;
}

/** `(routeId) -> limiter`, created lazily with the route's first-seen params. */
const registry = new Map<number, RouteLimiter>();

/** Drop all limiter state (tests). Each dev wasm dispatch shares this module-level
 *  registry, so a test that fires many `@ratelimit`-decorated routes in one file
 *  would otherwise carry counts across cases; reset between cases for isolation. */
export function __resetRatelimitForTests(): void {
    registry.clear();
}

export interface DevDecision {
    allowed: boolean;
    /** Whole seconds to wait before retrying (>= 1 when denied, 0 when allowed). */
    retryAfterSecs: number;
}

/**
 * Account one event for `identity` against route `routeId` and return the
 * verdict. Mirrors `SharedLimiter::check` semantics. `now` is wall-clock ms
 * (`Date.now()`), which is fine for a single dev process.
 */
export function ratelimitCheck(
    routeId: number,
    strategy: number,
    limit: number,
    window: number,
    identity: string,
    now: number,
): DevDecision {
    let rl = registry.get(routeId);
    if (rl === undefined) {
        const a = Math.max(1, limit);
        const b = Math.max(1, window);
        const idleMs = idleAfterMs(strategy, a, b);
        rl = { strategy, a, b, keys: new ExpiringMap((st, at) => at - st.lastMs >= idleMs) };
        registry.set(routeId, rl);
    }
    if (rl.strategy === STRATEGY_TRAILING) return checkTrailing(rl, identity, now);
    if (rl.strategy === STRATEGY_TOKEN_BUCKET) return checkBucket(rl, identity, now);
    return checkWindow(rl, identity, now, rl.strategy === STRATEGY_SLIDING);
}

/** How long a key must be idle before it decides like a key never seen: a full refill for the
 *  bucket, one window for a trailing or fixed count, two for a sliding one. */
function idleAfterMs(strategy: number, a: number, b: number): number {
    if (strategy === STRATEGY_TOKEN_BUCKET) return Math.ceil((a * 1000) / b);
    return b * 1000 * (strategy === STRATEGY_SLIDING ? 2 : 1);
}

function checkBucket(rl: RouteLimiter, key: string, now: number): DevDecision {
    const capMilli = rl.a * 1000;
    const refillPerSec = rl.b;
    const st = rl.keys.resolve(key, now, () => ({
        tokensMilli: capMilli,
        window: 0,
        cur: 0,
        prev: 0,
        lastMs: now,
    }));
    const elapsed = Math.max(0, now - st.lastMs);
    st.tokensMilli = Math.min(capMilli, st.tokensMilli + elapsed * refillPerSec);
    st.lastMs = now;
    if (st.tokensMilli >= 1000) {
        st.tokensMilli -= 1000;
        return { allowed: true, retryAfterSecs: 0 };
    }
    const needed = 1000 - st.tokensMilli;
    const waitMs = Math.ceil(needed / refillPerSec);
    return { allowed: false, retryAfterSecs: Math.max(1, Math.ceil(waitMs / 1000)) };
}

function checkWindow(rl: RouteLimiter, key: string, now: number, sliding: boolean): DevDecision {
    const limit = rl.a;
    const windowMs = rl.b * 1000;
    const curWindow = Math.floor(now / windowMs);
    const st = rl.keys.resolve(key, now, () => ({
        tokensMilli: 0,
        window: curWindow,
        cur: 0,
        prev: 0,
        lastMs: now,
    }));
    if (curWindow === st.window + 1) {
        st.prev = st.cur;
        st.cur = 0;
        st.window = curWindow;
    } else if (curWindow > st.window) {
        st.prev = 0;
        st.cur = 0;
        st.window = curWindow;
    }
    st.lastMs = now;
    const posInWindow = now % windowMs;
    const effective = sliding
        ? Math.floor((st.prev * (windowMs - posInWindow)) / windowMs) + st.cur
        : st.cur;
    if (effective < limit) {
        st.cur += 1;
        return { allowed: true, retryAfterSecs: 0 };
    }
    const waitMs = windowMs - posInWindow;
    return { allowed: false, retryAfterSecs: Math.max(1, Math.ceil(waitMs / 1000)) };
}

/** Exact (now - window, now] count. Expired prefixes are compacted amortized O(1). */
function checkTrailing(rl: RouteLimiter, key: string, now: number): DevDecision {
    const st = rl.keys.resolve(key, now, () => ({
        tokensMilli: 0,
        window: 0,
        cur: 0,
        prev: 0,
        lastMs: now,
        events: [],
        first: 0,
    }));
    now = Math.max(now, st.lastMs);
    st.lastMs = now;
    const events = st.events ?? (st.events = []);
    let first = st.first ?? 0;
    const windowMs = rl.b * 1000;
    while (first < events.length && events[first] <= now - windowMs) first++;
    if (first > 0 && first * 2 >= events.length) {
        events.splice(0, first);
        first = 0;
    }
    st.first = first;
    if (events.length - first >= rl.a)
        return {
            allowed: false,
            retryAfterSecs: Math.max(1, Math.ceil((events[first] + windowMs - now) / 1000)),
        };
    events.push(now);
    return { allowed: true, retryAfterSecs: 0 };
}
