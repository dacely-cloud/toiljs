import { afterEach, describe, expect, it, vi } from 'vitest';

import { __resetRatelimitForTests } from '../src/devserver/config/ratelimit.js';
import { ClientAddress, trustedProxies, visitorKey } from '../src/devserver/http/client-address.js';
import { buildHostImports, freshDispatchState } from '../src/devserver/runtime/host.js';

const from = (ip: string, forwarded?: string) => ({
    ip,
    headers: { 'x-forwarded-for': forwarded },
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    __resetRatelimitForTests();
});

describe('client address', () => {
    it('is the socket peer when no proxy is configured, and says so once', () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        const clients = new ClientAddress();
        expect(clients.read(from('203.0.113.9'))).toBe('203.0.113.9');
        expect(stderr).not.toHaveBeenCalled();
        for (let i = 0; i < 20; i++)
            expect(clients.read(from('127.0.0.1', `198.51.100.${String(i)}`))).toBe('127.0.0.1');
        expect(stderr).toHaveBeenCalledTimes(1);
        expect(String(stderr.mock.calls[0][0])).toContain('trustedProxies');
    });

    it('takes the address the nearest proxy appended, never one the client wrote', () => {
        const clients = new ClientAddress(['127.0.0.1', '10.0.0.0/8', '::1']);
        expect(clients.read(from('127.0.0.1', '203.0.113.9'))).toBe('203.0.113.9');
        expect(clients.read(from('127.0.0.1', '1.1.1.1, 203.0.113.9'))).toBe('203.0.113.9');
        expect(clients.read(from('127.0.0.1', '1.1.1.1, 203.0.113.9, 10.2.3.4'))).toBe('203.0.113.9');
        expect(clients.read(from('0000:0000:0000:0000:0000:ffff:7f00:0001', '2001:DB8::1'))).toBe(
            '2001:db8::1',
        );
        expect(clients.read(from('203.0.113.50', '1.1.1.1'))).toBe('203.0.113.50');
    });

    it('falls back to the peer for a malformed or excessive chain', () => {
        const clients = new ClientAddress(['127.0.0.1']);
        for (const chain of ['nonsense', 'nonsense, 127.0.0.1', '', Array(33).fill('1.1.1.1').join(','), ' '.repeat(4096) + '1.1.1.1'])
            expect(clients.read(from('127.0.0.1', chain))).toBe('127.0.0.1');
    });

    it('rejects an entry it cannot apply instead of ignoring it', () => {
        for (const entry of ['proxy.local', '10.0.0.0/33', '10.0.0.0/0', '10.0.0.0/x', ''])
            expect(() => new ClientAddress([entry]), entry).toThrow('trustedProxies');
    });

    it('lets the environment replace the configured list', () => {
        expect(trustedProxies(['10.0.0.1'])).toEqual(['10.0.0.1']);
        vi.stubEnv('TOILJS_TRUSTED_PROXIES', '127.0.0.1, ::1');
        expect(new ClientAddress(trustedProxies(undefined)).read(from('::1', '1.2.3.4'))).toBe('1.2.3.4');
        vi.stubEnv('TOILJS_TRUSTED_PROXIES', '');
        expect(trustedProxies(['10.0.0.1'])).toEqual([]);
    });

    it('counts one IPv6 network as one visitor', () => {
        expect(visitorKey('203.0.113.9')).toBe('203.0.113.9');
        expect(visitorKey('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
        expect(visitorKey('2001:db8::6')).toBe('2001:db8:0:0::/64');
        expect(visitorKey('::1')).toBe('0:0:0:0::/64');
        const check = (clientIp: string): number => {
            const state = freshDispatchState();
            state.clientIp = clientIp;
            const memory = new WebAssembly.Memory({ initial: 1 });
            const { env } = buildHostImports({ memory }, state);
            return (env.ratelimit_check as (...args: number[]) => number)(7, 0, 2, 3600, 0, 0);
        };
        expect(check('2001:db8:1:2::1')).toBe(1);
        expect(check('2001:db8:1:2::2')).toBe(1);
        expect(check('2001:db8:1:2:ffff::3')).toBeLessThan(0);
        expect(check('2001:db8:1:3::1')).toBe(1);
    });
});
