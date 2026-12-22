import fs from 'node:fs';

/** Text only the built-in auth controller compiles into a guest (`deriveSalt`). */
const CONTROLLER_MARK = 'toil-auth-salt-v1:';

/** Largest body a built-in auth route reads: a 16 KiB Google token, or keys and signatures of a few KiB. */
export const AUTH_MAX_BODY_LENGTH = 32 * 1024;

/** The routes of `server/auth/AuthController.ts` that read a body. */
export const AUTH_POST_ROUTES = [
    '/auth/google/start',
    '/auth/google/login',
    '/auth/register/start',
    '/auth/register/finish',
    '/auth/confirm',
    '/auth/confirm/resend',
    '/auth/login/start',
    '/auth/login/finish',
    '/auth/reset/request',
    '/auth/reset/start',
    '/auth/reset/finish',
    '/auth/delete',
    '/auth/logout',
    '/auth/logout-all',
    '/auth/2fa/verify',
    '/auth/2fa/setup',
    '/auth/2fa/setup/verify',
] as const;

/** Whether a built guest mounts the built-in auth routes; an app may use those paths itself. */
export function mountsAuthRoutes(wasmFile: string | undefined): boolean {
    return (
        wasmFile !== undefined &&
        fs.existsSync(wasmFile) &&
        fs.readFileSync(wasmFile).includes(CONTROLLER_MARK, 0, 'utf16le')
    );
}
