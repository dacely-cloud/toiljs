/** Who a request came from, for `clientIp()` and the per-visitor rate limits. */
import { BlockList, isIP, SocketAddress } from 'node:net';

const MAX_FORWARDED_LENGTH = 4096;
const MAX_FORWARDED_HOPS = 32;

/** The request fields the client address is read from. */
export interface AddressedRequest {
    readonly ip: string;
    readonly headers: Readonly<Record<string, string | undefined>>;
}

/** Canonical text of an address: IPv4-mapped IPv6 as IPv4, other IPv6 compressed. Null if invalid. */
function canonicalAddress(text: string): string | null {
    const kind = isIP(text);
    if (kind === 0) return null;
    if (kind === 4) return text;
    const { address } = new SocketAddress({ address: text, family: 'ipv6' });
    const mapped = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : '';
    return isIP(mapped) === 4 ? mapped : address;
}

/** Whether a socket peer is a program on this machine. */
export function isLoopback(peer: string): boolean {
    const address = canonicalAddress(peer);
    return address === '::1' || address?.startsWith('127.') === true;
}

/**
 * The key a per-visitor limit counts under. One IPv6 customer owns at least a /64, so
 * counting single addresses would give one visitor 2^64 separate budgets.
 */
export function visitorKey(address: string): string {
    if (isIP(address) !== 6) return address;
    const [head = '', tail] = address.split('::');
    const groups = head === '' ? [] : head.split(':');
    if (tail !== undefined) {
        const last = tail === '' ? [] : tail.split(':');
        while (groups.length + last.length < 8) groups.push('0');
        groups.push(...last);
    }
    return `${groups.slice(0, 4).join(':')}::/64`;
}

/**
 * Reads the client address. The socket peer is the client unless it is a configured
 * proxy; then `X-Forwarded-For` is walked from its right end, where proxies append,
 * to the first address that is not a configured proxy. Everything left of that was
 * written by the client and is never used.
 */
export class ClientAddress {
    private readonly proxies = new BlockList();
    private readonly configured: boolean;
    private warned = false;

    /** @param trusted - proxy addresses or CIDR ranges, e.g. `127.0.0.1` or `10.0.0.0/8` */
    public constructor(trusted: readonly string[] = []) {
        for (const entry of trusted) this.trust(entry.trim());
        this.configured = trusted.length > 0;
    }

    public read(request: AddressedRequest): string {
        const peer = canonicalAddress(request.ip) ?? request.ip;
        const forwarded = request.headers['x-forwarded-for'];
        if (forwarded === undefined || forwarded === '') return peer;
        if (!this.configured) this.warnIgnored(peer);
        if (!this.isProxy(peer) || forwarded.length > MAX_FORWARDED_LENGTH) return peer;
        const hops = forwarded.split(',');
        if (hops.length > MAX_FORWARDED_HOPS) return peer;
        let current = peer;
        for (const hop of hops.reverse()) {
            if (!this.isProxy(current)) break;
            const address = canonicalAddress(hop.trim());
            if (address === null) return peer;
            current = address;
        }
        return current;
    }

    private trust(entry: string): void {
        const [text = '', prefix] = entry.split('/');
        const address = canonicalAddress(text);
        const family = address !== null && isIP(address) === 4 ? 'ipv4' : 'ipv6';
        const bits = prefix === undefined ? null : Number(prefix);
        const valid =
            address !== null &&
            (bits === null ||
                (/^\d+$/.test(prefix ?? '') && bits > 0 && bits <= (family === 'ipv4' ? 32 : 128)));
        if (!valid)
            throw new Error(
                `trustedProxies: "${entry}" is not an IP address or a CIDR range like 10.0.0.0/8`,
            );
        if (bits === null) this.proxies.addAddress(address, family);
        else this.proxies.addSubnet(address, bits, family);
    }

    private isProxy(address: string): boolean {
        const kind = isIP(address);
        return kind !== 0 && this.proxies.check(address, kind === 4 ? 'ipv4' : 'ipv6');
    }

    /** Without this an unconfigured proxy silently puts all visitors into one rate limit. */
    private warnIgnored(peer: string): void {
        if (this.warned) return;
        this.warned = true;
        process.stderr.write(
            `  ⚠ ignoring X-Forwarded-For from ${peer}: no trusted proxy is configured. Behind a reverse proxy, ` +
                `add its address to server.trustedProxies (or TOILJS_TRUSTED_PROXIES), or all visitors share one rate limit.\n`,
        );
    }
}

/** The `TOILJS_TRUSTED_PROXIES` list when set, else the configured one. */
export function trustedProxies(configured: readonly string[] | undefined): readonly string[] {
    const env = process.env.TOILJS_TRUSTED_PROXIES;
    if (env === undefined) return configured ?? [];
    return env.split(',').filter((entry) => entry.trim() !== '');
}
