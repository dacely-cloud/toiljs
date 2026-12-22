import fs from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import net from 'node:net';
import path from 'node:path';

/** Files the dev toolbar opens or reads: what a page or an email template is written in. */
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|mdx?|css|s[ac]ss|less|html)$/i;

/**
 * Resolves a dev-tool `file` param to a source file genuinely inside the project, or null.
 * Guards against `..` traversal, sibling-prefix escapes (`<root>-evil/x.ts`), symlinks that
 * point outside (realpath re-check), and files that are not source: secrets, keys and data
 * live in dotfiles, dot directories or other formats.
 */
export function projectSourceFile(root: string, file: string | null): string | null {
    if (!file) return null;
    let real: string;
    let realRoot: string;
    try {
        real = fs.realpathSync(path.resolve(file));
        realRoot = fs.realpathSync(root);
        if (!fs.statSync(real).isFile()) return null;
    } catch {
        // A path that does not resolve names no source file.
        return null;
    }
    const relative = path.relative(realRoot, real);
    if (path.isAbsolute(relative)) return null;
    const parts = relative.split(path.sep);
    if (parts.some((part) => part.startsWith('.') || part === 'node_modules')) return null;
    return SOURCE_FILE.test(real) ? real : null;
}

/** Whether `host` (a Host header) names this machine or one the developer allowed in Vite. */
function isDevHost(
    host: string | undefined,
    allowed: true | readonly string[] | undefined,
): boolean {
    if (host === undefined || allowed === true) return true;
    const name = host.replace(/:\d+$/, '').toLowerCase();
    if (name === 'localhost' || name.endsWith('.localhost')) return true;
    if (net.isIP(name.replace(/^\[|\]$/g, '')) !== 0) return true;
    return (allowed ?? []).some((entry) =>
        entry.startsWith('.') ? name === entry.slice(1) || name.endsWith(entry) : name === entry,
    );
}

/**
 * Whether a request may use the dev endpoints (they open files, read source, and spend AI
 * credits). `Sec-Fetch-Site` must be `same-origin` (the toolbar), `none` (the address bar) or
 * absent (curl), which stops other sites; the Host check stops a site that points its own
 * name at this machine and so counts as same-origin.
 */
export function isDevToolRequest(
    headers: IncomingHttpHeaders,
    allowedHosts: true | readonly string[] | undefined,
): boolean {
    const site = headers['sec-fetch-site'];
    return (
        (site === undefined || site === 'same-origin' || site === 'none') &&
        isDevHost(headers.host, allowedHosts)
    );
}
