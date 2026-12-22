import { expect, it } from 'vitest';

import {
    applyCacheRule,
    lookupCache,
    requestCredentials,
    type CacheRequest,
} from '../src/devserver/http/cache.js';

const request = (path: string, cookie?: string, body = ''): CacheRequest => ({
    host: 'app',
    method: 'POST',
    path,
    body: Buffer.from(body),
    credentials: requestCredentials(cookie === undefined ? [] : [['Cookie', cookie]]),
});
const save = (of: CacheRequest, body: string, directive = 'edge=5;auth=1'): void => {
    applyCacheRule(of, {
        status: 200,
        headers: [['toil-cache-control', directive]],
        body: Buffer.from(body),
        sendfile: null,
    });
};
const read = (of: CacheRequest): string | null => {
    const hit = lookupCache(of);
    return hit === null ? null : Buffer.from(hit.body).toString();
};

it('serves a signed-in copy only to the same credentials', () => {
    save(request('/me', 'a=1'), 'alice');
    expect(read(request('/me', 'a=1'))).toBe('alice');
    expect(read(request('/me', 'b=2'))).toBeNull();
    expect(read(request('/me'))).toBeNull();
    save(request('/me', 'b=2'), 'bob', 'edge=5');
    expect(read(request('/me', 'b=2'))).toBeNull();
});

it('still shares an anonymous copy with everyone', () => {
    save(request('/news'), 'news', 'edge=5');
    expect([read(request('/news')), read(request('/news', 'a=1'))]).toEqual(['news', 'news']);
});

it('tells apart two bodies with the same length and 32-bit FNV-1a hash', () => {
    const fnv = (text: string): number => {
        let h = 0x811c9dc5;
        for (const byte of Buffer.from(text)) h = Math.imul(h ^ byte, 0x01000193) >>> 0;
        return h;
    };
    const seen = new Map<number, string>();
    let pair: readonly [string, string] | undefined;
    for (let i = 0; pair === undefined; i++) {
        const text = i.toString(36).padStart(8, '0');
        const other = seen.get(fnv(text));
        if (other !== undefined) pair = [other, text];
        seen.set(fnv(text), text);
    }
    save(request('/q', undefined, pair[0]), 'first', 'edge=5');
    expect(read(request('/q', undefined, pair[0]))).toBe('first');
    expect(read(request('/q', undefined, pair[1]))).toBeNull();
});
