import { beforeEach, expect, it } from 'vitest';
import { ExpiringMap } from '../src/devserver/config/expiring-map.js';
import {
    __resetRatelimitForTests,
    ratelimitCheck,
    STRATEGY_FIXED,
    STRATEGY_SLIDING,
    STRATEGY_TOKEN_BUCKET,
    STRATEGY_TRAILING,
} from '../src/devserver/config/ratelimit.js';
beforeEach(__resetRatelimitForTests);
it('enforces an exact trailing hour across aligned boundaries and computes the earliest retry', () => {
    const check = (now: number, key = 'user') =>
        ratelimitCheck(1, STRATEGY_TRAILING, 10, 3600, key, now);
    for (let i = 0; i < 10; i++) expect(check(3599999).allowed).toBe(true);
    expect(check(3600000)).toEqual({ allowed: false, retryAfterSecs: 3600 });
    expect(check(7199998)).toEqual({ allowed: false, retryAfterSecs: 1 });
    expect(check(7199998, 'another').allowed).toBe(true);
    for (let i = 0; i < 10; i++) expect(check(7199999).allowed).toBe(true);
    expect(check(7199999).allowed).toBe(false);
});
it('matches a timestamp-log reference through bursts, expiry and prefix compaction', () => {
    const accepted: number[] = [];
    let now = 0;
    for (let i = 0; i < 10000; i++) {
        now += (Math.imul(i, 104729) >>> 0) % 300;
        while (accepted.length && accepted[0] <= now - 10000) accepted.shift();
        const allowed = accepted.length < 17;
        const expected = allowed ? 0 : Math.max(1, Math.ceil((accepted[0] + 10000 - now) / 1000));
        expect(ratelimitCheck(2, STRATEGY_TRAILING, 17, 10, 'user', now)).toEqual({
            allowed,
            retryAfterSecs: expected,
        });
        if (allowed) accepted.push(now);
    }
});

it('forgets spent keys as traffic continues, and keeps the ones still counting', () => {
    const map = new ExpiringMap<{ at: number }>((value, now) => now - value.at >= 60);
    for (let i = 0; i < 1000; i++) map.resolve(`flood-${i}`, 0, () => ({ at: 0 }));
    expect(map.size).toBe(1000);
    const kept = map.resolve('kept', 30, () => ({ at: 30 }));
    for (let i = 0; i < 1000; i++)
        expect(map.resolve('kept', 60, () => ({ at: 60 }))).toBe(kept);
    expect(map.size).toBe(1);
});
it.each([STRATEGY_FIXED, STRATEGY_SLIDING, STRATEGY_TOKEN_BUCKET, STRATEGY_TRAILING])(
    'decides the same with and without other keys expiring (strategy %i)',
    (strategy) => {
        const run = (route: number, noise: boolean): boolean[] => {
            const verdicts: boolean[] = [];
            const window = strategy === STRATEGY_TOKEN_BUCKET ? 1 : 7;
            let now = 0;
            for (let i = 0; i < 4000; i++) {
                now += (Math.imul(i, 104729) >>> 0) % 900;
                if (noise) ratelimitCheck(route, strategy, 5, window, `other-${i % 97}`, now);
                verdicts.push(ratelimitCheck(route, strategy, 5, window, 'user', now).allowed);
            }
            return verdicts;
        };
        const alone = run(1, false);
        expect(alone).toContain(false);
        expect(run(2, true)).toEqual(alone);
    },
);
