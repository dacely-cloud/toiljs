/** RFC 9110 tchar token, the only bytes allowed in a header name. */
const TCHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Refuse a guest response header that would change the shape of the response: uWebSockets
 * writes names and values as they are, so a line break in a redirect target built from user
 * input would start another header or the body.
 *
 * @throws {Error} When the name is not a token or the value holds CR, LF or NUL.
 */
export function assertResponseHeader(name: string, value: string): void {
    if (!TCHAR.test(name)) throw new Error(`invalid header name: ${JSON.stringify(name)}`);
    if (/[\r\n\0]/.test(value)) throw new Error(`header ${name} contains CR, LF or NUL`);
}
