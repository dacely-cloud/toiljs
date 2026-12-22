import { AuthRealm } from 'toiljs/server/auth/AuthRealm';
import { Username, EmailKey, EmailOwner, TokenId, TokenRec, ChallengeId, AuthAccount, Challenge, TwoFaId, TwoFaChallenge, DeletedAccountKey, DeletedAccountMarker, AuthDb } from './AuthStore';
import { AuthMaintenance } from './AuthMaintenance';
import { GoogleIdentity } from './GoogleIdentity';
import { Authenticator } from './Authenticator';
import { FactorRepository } from './FactorSettings';
import { SessionEpochs } from './SessionEpochs';
import { Response, RouteContext, base64UrlEncode } from 'toiljs/server/runtime';
import { DataReader, DataWriter } from 'data';

// Direct toilscript consumers retain the default policy without generated authlib.
// toiljs builds supply constant policies from server.authRoutes, before any action I/O.
@inline function googleRoutesEnabled(): bool {
    if (isDefined(__toilAuthGoogleEnabled)) return __toilAuthGoogleEnabled();
    return true;
}
@inline function twoFactorSetupEnabled(): bool {
    if (isDefined(__toilAuthTwoFactorSetupEnabled)) return __toilAuthTwoFactorSetupEnabled();
    return true;
}

@inline function deleteAccountEnabled(): bool {
    if (isDefined(__toilAuthDeleteAccountEnabled)) return __toilAuthDeleteAccountEnabled();
    return true;
}

/**
 * Built-in Toil PQ-Auth controller: the full post-quantum password-login API
 * (`/auth/register|login/start|finish`) plus sessions (`/auth/me`, `/auth/logout`),
 * plus EMAIL VERIFICATION (`/auth/confirm`, `/auth/confirm/resend`) and PASSWORD
 * RESET (`/auth/reset/request|start|finish`), mounted automatically when an app
 * opts in with `server: { auth: true }` (or `import 'toiljs/server/auth'`). It is
 * a framework-shipped SOURCE file the build APPENDS to the toilscript entry set,
 * so its `@data`/`@database`/`@rest` decorators weave and its `@rest` class
 * self-mounts at `/auth/*` — no hand-written boilerplate.
 *
 * The password never leaves the browser. The client blinds it through the
 * server-keyed OPRF (precomputation-resistant keyed salt), stretches the OPRF
 * output with Argon2id into an ML-DSA-44 keypair, and registers only the public
 * key (+ a proof-of-possession). Login is a challenge-response that also runs an
 * ML-KEM-768 key encapsulation: the server proves its identity by returning a
 * confirmation tag only derivable from the decapsulated shared secret (mutual
 * auth). See `server/globals/auth.ts` (the `AuthService` global) and the client
 * half in `toiljs/client` (`Auth.register` / `Auth.login`).
 *
 * EMAIL VERIFICATION: registration now collects the user's email. When email
 * confirmation is REQUIRED for the domain (the plain env var
 * `AUTH_REQUIRE_EMAIL_CONFIRMATION=true`, which the edge also force-sets from the
 * per-domain "Dacely setting" `TOIL_AUTH_REQUIRE_EMAIL_CONFIRMATION`), a new
 * account is stored unconfirmed and emailed a one-time confirm link; login is
 * refused (a distinguishable status) until the account is confirmed. When the
 * toggle is off, accounts are auto-confirmed and no email is sent.
 *
 * PASSWORD RESET: a reset is an AUTHORIZED RE-REGISTER. `/reset/request` emails a
 * one-time reset link (always a generic 200, never revealing whether the email
 * exists); the link drives `/reset/start` (peek the token -> OPRF) then
 * `/reset/finish` (consume the token -> verify a fresh proof-of-possession over
 * the NEW public key -> overwrite the stored `publicKey`). The password itself is
 * never involved server-side; only the derived ML-DSA public key changes.
 *
 * STORAGE: backed by ToilDB (`@database AuthDb`). Accounts are a `record`
 * collection keyed by username; an `emails` record maps email -> username (a
 * uniqueness index so reset can find an account by email); login challenges and
 * one-time confirm/reset tokens are `record`s consumed exactly once with
 * `getDelete` (atomic fetch-and-delete). Tokens are stored HASHED (only the raw
 * token in the emailed link is usable), each carrying its own expiry (there is no
 * native TTL; expiry is checked against the clock, consume-before-validate). The
 * dev server emulates these `env.data.*` host imports in process; the production
 * edge backs the SAME API with persistent ToilDB.
 *
 * Wire: every body/response is binary (`DataWriter`/`DataReader`), never JSON.
 *
 * Tuning (audience, TTLs, Argon2id params, rate-limit tuples) is fixed here for
 * now; config-driven overrides are a documented follow-up. The secret trio
 * (`AUTH_SESSION_SECRET` / `AUTH_OPRF_SEED` / `AUTH_KEM_SK`) resolves lazily from
 * the tenant env store with DEV fallbacks, so this runs with zero config.
 */

// Demo-light Argon2id params (responsive in a browser tab). A real deployment
// uses >= 256 MiB / >= 3 iterations. The client derives against whatever it is
// handed, so this is the single source of truth.
const MEM_KIB: u32 = 32768; // 32 MiB
const ITERS: u32 = 2;
const PAR: u32 = 1;

const CHALLENGE_TTL_SECS: u64 = 120;
const CONFIRM_TTL_SECS: u64 = 86400; // email confirm link valid 24h
const RESET_TTL_SECS: u64 = 3600; // password reset link valid 1h

// register/finish + login/finish status bytes (0 = ok).
const ST_OK: u8 = 0;
const ST_TAKEN: u8 = 1; // username already registered
const ST_EMAIL_TAKEN: u8 = 2; // email already in use (register)
const ST_UNCONFIRMED: u8 = 2; // email not confirmed (login) — distinct endpoint, reuses the value
// login/finish 2FA status: the credential verified but a SECOND factor is
// required; no session is minted (see loginFinish). Distinct from ST_OK(0) /
// ST_UNCONFIRMED(2) so the client can branch.
const ST_TWOFA_REQUIRED: u8 = 3;

// Two-factor METHOD enum (append-only; the value is stored in AuthAccount and in
// every challenge, so NEVER renumber). 0 = 2FA off. Adding a method is one new
// value here plus a deliver arm + a verify arm (see the `switch (method)` sites);
// the challenge lifecycle and the login wiring do NOT change.
const TWOFA_NONE: u8 = 0;
const TWOFA_EMAIL: u8 = 1;
const TWOFA_TOTP: u8 = 2;

// 2FA challenge tuning. The code is single-use, TTL'd, and attempt-limited (all
// enforced against the stored challenge, independent of the per-IP @ratelimit).
const TWOFA_TTL_SECS: u64 = 300; // a login/setup code is valid 5 minutes
const TWOFA_MAX_ATTEMPTS: u32 = 5; // wrong-code guesses before the challenge dies
const TWOFA_DIGITS: i32 = 6; // digits in an emailed numeric code

// RACE-FREE per-challenge attempt cap. The `ch.attempts` counter below is a
// non-atomic get+patch across two host calls, so on the edge (a fresh wasm
// instance per request across 14 workers) N concurrent verifies for ONE
// challenge can each read attempts=0 and all guess before any patch lands -- a
// lost-update TOCTOU that lifts the intended 5-guess cap to the attacker's
// in-flight concurrency. The per-IP @ratelimit does NOT backstop a many-IP
// attacker. So we ALSO count each verify against a host-side EXACT limiter keyed
// on the CHALLENGE itself (twoFaId / setup username), never the peer IP: the
// count is atomic and shared across all workers, so total guesses per challenge
// are hard-capped regardless of source IP or request concurrency. `ch.attempts`
// stays as the primary (UX-friendly, burns-the-row) sequential path; this is the
// concurrency backstop. The routeIds sit just under i32::MAX so they can never
// collide with the `@ratelimit` decorator's monotonic-from-0 routeIds.
const TWOFA_VERIFY_RL_ROUTE: i32 = 2147483001;
const TWOFA_SETUP_RL_ROUTE: i32 = 2147483002;
const TOTP_ACCOUNT_RL_ROUTE: i32 = 2147483003;
const EMAIL_EXISTS_RL_ROUTE: i32 = 2147483004;
const EMAIL_CODE_ACCOUNT_RL_ROUTE: i32 = 2147483005;
// The host strategy tag for SlidingWindow (matches `RateLimit.SlidingWindow` and
// what the @ratelimit decorator lowers to). Used as a raw int because `RateLimit`
// is a type-only ambient enum with no runtime backing in a handler body.
const TWOFA_RL_STRATEGY: i32 = 1;

// Resolved-and-cached per instance; the audience id (server config, never
// client-echoed). Read lazily (not at module top level) so the env host import
// runs during a dispatch, when the request host is bound — the same pattern
// AuthService uses for its secrets.
let __aud: string | null = null;
function aud(): string {
    const cached = __aud;
    if (cached != null) return cached;
    const v = Environment.getSecure('TOIL_AUTH_AUDIENCE');
    const resolved = v != null ? v : 'toil';
    __aud = resolved;
    return resolved;
}

/**
 * The tenant domain the stable {@link ToilUserId} is scoped to: the configured
 * `TOIL_AUTH_DOMAIN` if set, else the request's `Host` header, else `localhost`.
 * It only needs to be stable per deployment (it is one of the SHA-256 inputs of
 * the user id), so any robust per-deployment host source is fine.
 */
function authDomain(ctx: RouteContext): string {
    const configured = Environment.getSecure('TOIL_AUTH_DOMAIN');
    if (configured != null) return configured;
    const host = ctx.request.header('host');
    if (host != null) return host;
    return 'localhost';
}

/**
 * The per-request TENANT REALM that EVERY AuthDb key and one-time code/token is
 * scoped to: the routed, NORMALIZED Host (lowercased, port-stripped, IPv6-bracket
 * aware). DERIVED IDENTICALLY to the session cookie's tenant tag
 * (`server/globals/auth.ts` `__sessionTenantTag`) so the DB data and the session
 * agree on "which domain" a request belongs to.
 *
 * This is the HARD cross-domain boundary. The realm is folded into every physical
 * key (`Username`/`EmailKey`/`TwoFaId`/`ChallengeId`) and every one-time verifier
 * (`tokenId`/`twoFaCodeHash`/`deriveSalt`), so a confirm/reset/2FA artifact minted
 * under domain A addresses a DIFFERENT row AND hashes to a DIFFERENT verifier under
 * domain B: a single toildb tenant that fronts multiple domains can NOT let an auth
 * code from one be redeemed on another. Mint-realm and redeem-realm must match, and
 * both are this normalized Host, so a code is bound to the domain it was issued on.
 */
function realm(ctx: RouteContext): string {
    const raw = ctx.request.header('host');
    return raw == null ? '' : AuthRealm.normalize(raw);
}

/** A lenient truthy read of a plain env var, ALIGNED with the edge's HostConfig
 *  parse (`!matches!(v.trim(), "0"|"false"|"no"|"off")`). A strict `== "true"` would
 *  let a tenant slip a truthy-but-non-canonical value ("1"/"on"/"TRUE"/"true ") past
 *  the guest while the edge treated it as opted-in and skipped the force-on
 *  injection, defeating the platform mandate. Same parse on both sides closes that. */
function envTruthy(key: string): bool {
    const v = Environment.get(key);
    if (v == null) return false;
    const t = v.trim().toLowerCase();
    return t.length != 0 && t != '0' && t != 'false' && t != 'no' && t != 'off';
}

/**
 * Whether REGISTRATION emails a confirm link and stores the account UNCONFIRMED.
 * This is the register-time email-verification switch; on its own it does NOT block
 * login (an unconfirmed user can still sign in; the app can nudge them to verify).
 * Turned on by `AUTH_EMAIL_CONFIRMATION`, and IMPLIED by {@link requireConfirmation}
 * (you cannot require a confirmation you never send).
 */
function sendConfirmationEmail(): bool {
    return envTruthy('AUTH_EMAIL_CONFIRMATION') || requireConfirmation();
}

/**
 * Whether this domain BLOCKS login until the email is confirmed (the stricter
 * form; it also sends the confirm email at register, via {@link sendConfirmationEmail}).
 * A plain (tenant-readable) env var so an app can opt in itself; the edge ALSO
 * force-sets it to "true" from the per-domain platform toggle
 * `HostConfig.require_email_confirmation` (reserved key
 * `TOIL_AUTH_REQUIRE_EMAIL_CONFIRMATION`), so a Dacely per-domain setting can turn it
 * on without the app changing a line.
 */
function requireConfirmation(): bool {
    return envTruthy('AUTH_REQUIRE_EMAIL_CONFIRMATION');
}

/** Whether this account must confirm its email before it can sign in. */
function awaitsConfirmation(acct: AuthAccount): bool {
    return !acct.emailConfirmed && (acct.confirmBy != 0 || requireConfirmation());
}

/** Whether the username and email of a never-confirmed account are free again. */
function reservationExpired(acct: AuthAccount): bool {
    return !acct.emailConfirmed && acct.confirmBy != 0 && nowSecs() >= acct.confirmBy;
}

/**
 * A request Host header is safe to use as an emailed-link authority ONLY if it is
 * a bare host[:port] with no userinfo/path/whitespace. The edge routes on a
 * PORT-STRIPPED, lowercased host, so a crafted `Host: victim.com:@attacker.com`
 * routes to the VICTIM tenant yet, dropped raw into `https://<host>/...`,
 * reparents the URL authority to attacker.com (browsers read `victim.com:` as
 * userinfo) -- a classic reset-link poisoning that mails the victim a link whose
 * token is delivered to the attacker. So we hard-reject anything but
 * `[A-Za-z0-9.:-]` plus IPv6 brackets; a poisoned Host yields `null`.
 */
function safeAuthority(host: string): string | null {
    if (host.length == 0 || host.length > 255) return null;
    for (let i = 0; i < host.length; i++) {
        const c = host.charCodeAt(i);
        const ok =
            (c >= 48 && c <= 57) || // 0-9
            (c >= 65 && c <= 90) || // A-Z
            (c >= 97 && c <= 122) || // a-z
            c == 46 || // .
            c == 45 || // -
            c == 58 || // : (port separator)
            c == 91 || // [ (IPv6)
            c == 93; //  ] (IPv6)
        if (!ok) return null;
    }
    return host;
}

/** A tenant-configured base URL is trusted (they own it) but must still be a
 *  well-formed absolute http(s) origin with no control/injection chars: this value
 *  is concatenated into the emailed link, so a space (a second URL), a quote/angle
 *  (href breakout / HTML injection into the tenant's own emails), or a control
 *  (CR/LF) must all be rejected. */
function isAbsoluteHttpUrl(s: string): bool {
    if (!s.startsWith('https://') && !s.startsWith('http://')) return false;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        // Reject controls + space (<=0x20), DEL, and the quote/angle/backtick chars
        // that enable a second URL, an href breakout, or HTML injection.
        if (
            c <= 0x20 ||
            c == 0x7f ||
            c == 0x22 || // "
            c == 0x27 || // '
            c == 0x3c || // <
            c == 0x3e || // >
            c == 0x60 //   `
        ) {
            return false;
        }
    }
    return true;
}

/**
 * The absolute origin the emailed confirm/reset links point at. Prefer the
 * tenant-set `PUBLIC_BASE_URL` (they own it, validated). The request Host is
 * ATTACKER-CONTROLLED, so it is used ONLY after strict authority validation
 * ({@link safeAuthority}); a poisoned or absent Host falls back to localhost,
 * NEVER an attacker-supplied origin. This closes host-header reset-poisoning.
 */
function baseUrl(ctx: RouteContext): string {
    const configured = Environment.get('PUBLIC_BASE_URL');
    if (configured != null && configured.length > 0 && isAbsoluteHttpUrl(configured)) {
        let b = configured;
        while (b.endsWith('/')) b = b.slice(0, b.length - 1);
        return b;
    }
    const host = ctx.request.header('host');
    const safe = host != null ? safeAuthority(host) : null;
    if (safe != null) return 'https://' + safe;
    return 'http://localhost:3000';
}

function randomBytes(n: i32): Uint8Array {
    const b = new Uint8Array(n);
    crypto.getRandomValues(b);
    return b;
}

function nowSecs(): u64 {
    return <u64>(Date.now() / 1000);
}

/** One generic error on every failure path (anti-enumeration, anti-oracle). */
function fail(): Response {
    return Response.text('auth: request failed\n', 401);
}

/** A generic 200 that never reveals whether an email/account exists. */
function ackOk(): Response {
    return Response.text('ok\n', 200);
}

/**
 * Deterministic per-user Argon2id salt (16 bytes). With the OPRF providing
 * precomputation resistance, a public/deterministic salt is fine: it only needs
 * to be unique per user (the OPRF output already differs per user). Making it
 * deterministic means register and login agree with NO stored salt, and an
 * unknown user yields the SAME stable salt as a known one would -- no
 * enumeration oracle.
 */
function deriveSalt(host: string, username: string): Uint8Array {
    return crypto.sha256Text('toil-auth-salt-v1:' + host + '\x00' + username).slice(0, 16);
}

/**
 * An id for a pending sign-in: 7 bytes naming the account (from its public salt, so an unknown
 * user looks the same), one random slot, 8 random bytes. Rows are keyed by the first 8 bytes,
 * so abandoned sign-ins are overwritten and an account never holds more than 256.
 */
function pendingId(host: string, username: string): Uint8Array {
    const id = randomBytes(16);
    id.set(deriveSalt(host, username).subarray(0, 7));
    return id;
}

/** The row slot of a {@link pendingId}. */
function slotOf(id: Uint8Array): Uint8Array {
    return id.slice(0, 8);
}

/** The one-time-token lookup key: SHA-256 of `host || 0x00 || rawToken`. Storing
 *  only the hash means a leak of the token store yields nothing usable (the raw
 *  token lives only in the emailed link); folding the tenant realm IN means the
 *  same raw token addresses a DIFFERENT row per host, so a confirm/reset token
 *  minted on domain A can never be redeemed on domain B (its `tokenId` under B's
 *  realm is a different key that misses). */
function tokenId(host: string, raw: Uint8Array): TokenId {
    const prefix = Uint8Array.wrap(String.UTF8.encode(host + '\x00'));
    const buf = new Uint8Array(prefix.length + raw.length);
    buf.set(prefix, 0);
    buf.set(raw, prefix.length);
    return new TokenId(crypto.sha256(buf));
}

/** Mint a fresh 32-byte token; returns the raw bytes (for the link) — the store
 *  key is its hash. */
function mintToken(): Uint8Array {
    return randomBytes(32);
}

/**
 * A CSPRNG numeric code of `digits` decimal digits (leading zeros kept), using
 * REJECTION SAMPLING so there is NO modulo bias: a byte in [250,256) is rejected
 * (250 = the largest multiple of 10 that is <= 256), so every accepted byte maps
 * uniformly onto 0-9. Each digit is drawn independently until accepted.
 */
function randomCode(digits: i32): string {
    const buf = new Uint8Array(1);
    let s = '';
    for (let i = 0; i < digits; i++) {
        let b: i32 = 255;
        do {
            crypto.getRandomValues(buf);
            b = <i32>buf[0];
        } while (b >= 250); // reject the biased tail
        s += (b % 10).toString();
    }
    return s;
}

/** The stored 2FA verifier: SHA-256 of `host || 0x00 || username || 0x00 || code`.
 *  The tenant realm AND the username are bound INTO the hash (null separators,
 *  unambiguous), so a code is only ever valid for the account it was issued to AND
 *  the domain it was issued on -- a code from domain A can never satisfy the same
 *  user's challenge on domain B, even if the row were reachable. The plaintext code
 *  is NEVER stored. */
function twoFaCodeHash(host: string, username: string, code: string): Uint8Array {
    return crypto.sha256Text(host + '\x00' + username + '\x00' + code);
}

/** Constant-time equality of two fixed 32-byte SHA-256 hashes (XOR-accumulate,
 *  no early exit on the first differing byte). Mirrors the client `bytesEqual`. */
function ctEqual(a: Uint8Array, b: Uint8Array): bool {
    if (a.length != b.length) return false;
    let diff: i32 = 0;
    for (let i = 0; i < a.length; i++) diff |= (<i32>a[i]) ^ (<i32>b[i]);
    return diff == 0;
}

/** Whether `m` is a 2FA method this build understands (TWOFA_NONE or a supported
 *  method). ADD A METHOD: also accept its enum value here. */
function isKnownTwoFaMethod(m: u8): bool {
    return m == TWOFA_NONE || m == TWOFA_EMAIL || m == TWOFA_TOTP;
    // >>> e.g. `|| m == TWOFA_TOTP || m == TWOFA_SMS` <<<
}

/**
 * A plausible email address: length 3..254, exactly one `@` (not at either end), a
 * dotted domain (a `.` after the `@`, not adjacent to it or at the very end), and no
 * spaces or control characters. AssemblyScript has no RegExp, so this scans chars.
 * Mirrors the client `isValidEmail`; the client validates first, but a hostile client
 * can skip that, so the server re-checks BEFORE storing (never register `bob.com`).
 */
function isValidEmail(email: string): bool {
    if (email.length < 3 || email.length > 254) return false;
    let at: i32 = -1;
    for (let i = 0; i < email.length; i++) {
        const c = email.charCodeAt(i);
        if (c <= 32 || c == 127) return false; // no space / control chars
        if (c == 64) {
            // '@'
            if (at >= 0) return false; // a second '@' is invalid
            at = i;
        }
    }
    if (at <= 0 || at >= email.length - 1) return false; // '@' present, not first/last
    let dot: i32 = -1;
    for (let i = at + 1; i < email.length; i++) {
        if (email.charCodeAt(i) == 46) dot = i; // last '.' in the domain
    }
    if (dot < 0 || dot == at + 1 || dot == email.length - 1) return false; // dotted domain
    return true;
}

@rest('auth')
class Auth {
    /** GIS initialization: public client id + nonce, with an HttpOnly browser binding. */
    @ratelimit(RateLimit.SlidingWindow, 10, 60)
    @post('/google/start')
    public googleStart(ctx: RouteContext): Response {
        if (!googleRoutesEnabled()) return Response.text('not found\n', 404);
        if (!GoogleIdentity.configured()) return fail();
        const id = GoogleIdentity.clientId();
        if (id.length == 0) return fail();
        const nonce = crypto.toHex(randomBytes(32));
        const response = Response.bytes(new DataWriter().writeString(id).writeString(nonce).toBytes());
        response.setCookie(GoogleIdentity.start(ctx, realm(ctx), nonce));
        response.setHeader('cache-control', 'no-store');
        return response;
    }

    /** Verify signature/claims before any account I/O; never link accounts by email. */
    @ratelimit(RateLimit.SlidingWindow, 10, 60)
    @post('/google/login')
    public googleLogin(ctx: RouteContext): Response {
        if (!googleRoutesEnabled()) return Response.text('not found\n', 404);
        if (!GoogleIdentity.configured()) return fail();
        if (ctx.request.body.length > 16388) return fail();
        const r = new DataReader(ctx.request.body);
        const token = r.readBytes();
        if (!r.ok) return fail();
        const h = realm(ctx);
        const claims = GoogleIdentity.verify(ctx, h, token);
        if (claims == null || !isValidEmail(claims.email)) return fail();
        const username = claims.sub.length <= 55 ? 'google_s_' + claims.sub :
            'google_h_' + base64UrlEncode(crypto.sha256Text(claims.sub));
        const key = new Username(h, username);
        let observed = AuthDb.accounts.getCurrentSnapshot(key);
        if (observed == null && Db.lastError() != DbError.None) return fail();
        let acct: AuthAccount;
        const fresh = observed == null;
        if (observed == null) {
            acct = new AuthAccount();
            acct.username = username; acct.accountId = randomBytes(32); acct.registering = true;
            acct.email = claims.email; acct.emailConfirmed = claims.emailAuthoritative; acct.googleSubject = claims.sub;
            if (requireConfirmation()) acct.confirmBy = nowSecs() + CONFIRM_TTL_SECS;
            acct.toilUserId = ToilUserId.derive(crypto.sha256Text('google:' + claims.sub), username, authDomain(ctx)).toBytes();
            if (!AuthDb.accounts.compareExchange(key, null, acct)) return fail();
            observed = new DocumentSnapshot<AuthAccount>(acct, acct.encode());
        } else acct = observed.value;
        if (acct.deleting || (!fresh && this.wasDeleted(h, acct)) || acct.googleSubject != claims.sub) return fail();
        const finishingRegistration = acct.registering;
        if (acct.registering) {
            if (!this.reserveEmail(new EmailKey(h, acct.email), acct)) {
                AuthDb.accounts.compareDeleteSnapshot(key, observed);
                return fail();
            }
            SessionEpochs.activate(crypto.toHex(acct.toilUserId), h);
            AuthMaintenance.index(h, acct);
            AuthService.__initializeRegistration(ToilUserId.fromBytes(acct.toilUserId), username, acct.email);
            acct.registering = false;
        }
        // Bounded replay protection: one account CAS, no nonce/token collection or per-login rows.
        if (claims.issuedAt < acct.googleIssuedAt) return fail();
        if (claims.issuedAt > acct.googleIssuedAt) acct.googleNonces = new Array<string>();
        if (acct.googleNonces.includes(claims.nonce) || acct.googleNonces.length >= 16) return fail();
        acct.googleIssuedAt = claims.issuedAt; acct.googleNonces.push(claims.nonce);
        if (claims.emailAuthoritative && claims.email == acct.email) acct.emailConfirmed = true;
        if (!AuthDb.accounts.compareExchangeSnapshot(key, observed, acct)) return fail();
        if (awaitsConfirmation(acct)) {
            if (finishingRegistration) this.issueConfirmation(h, ctx, username, acct.email, acct);
            const response = Response.bytes(new DataWriter().writeU8(ST_UNCONFIRMED).toBytes());
            response.setCookie(GoogleIdentity.cookie(ctx, '', 0));
            response.setHeader('cache-control', 'no-store');
            return response;
        }
        const userData = __toilEncodeAuthUser(acct.toilUserId, username);
        const state = SessionEpochs.read(SessionEpochs.key(userData));
        const epoch = state.revision;
        const settings = FactorRepository.read(h, this.factorName(acct), acct.twoFactorMethod, state);
        const w = new DataWriter();
        if (settings.method != TWOFA_NONE) {
            const raw = pendingId(h, username);
            const ch = new TwoFaChallenge();
            ch.id = raw;
            ch.username = username; ch.accountId = acct.accountId; ch.method = settings.method;
            ch.settingsRevision = settings.revision; ch.encryptedSecret = settings.encryptedSecret;
            ch.exp = nowSecs() + TWOFA_TTL_SECS; ch.sessionVersion = 3; ch.sessionEpoch = epoch;
            ch.codeHash = settings.method == TWOFA_TOTP ? new Uint8Array(1) :
                this.twoFaDeliver(h, settings.method, username, acct.email, 'Your login code', 'sign in');
            if (ch.codeHash.length == 0) return fail();
            AuthDb.twoFaLogins.upsert(new TwoFaId(h, slotOf(raw)), ch);
            w.writeU8(ST_TWOFA_REQUIRED).writeBytes(raw);
        } else w.writeU8(ST_OK).writeBytes(userData);
        const response = Response.bytes(w.toBytes());
        if (settings.method == TWOFA_NONE) {
            response.setCookie(AuthService.mintSession(userData, AuthService.DEFAULT_SESSION_TTL_SECS, epoch));
            response.setCookie(AuthService.userCookie(userData));
        }
        response.setCookie(GoogleIdentity.cookie(ctx, '', 0));
        response.setHeader('cache-control', 'no-store');
        return response;
    }

    /** POST /auth/register/start  body: str(username) bytes(blinded)
     *  resp: u8(status=0) u32(mem) u32(iters) u32(par) bytes(salt) bytes(evaluated)
     *  No taken-oracle: always succeeds; register/finish rejects a duplicate.
     *  Reused verbatim by password reset (the OPRF for the NEW password). */
    @ratelimit(RateLimit.SlidingWindow, 5, 60)
    @post('/register/start')
    public registerStart(ctx: RouteContext): Response {
        const r = new DataReader(ctx.request.body);
        const username = r.readString();
        const blinded = r.readBytes();
        if (!r.ok) return fail();
        const evaluated = AuthService.oprfEvaluate(username, blinded);
        if (evaluated.length != AuthService.OPRF_ELEMENT_LEN) return fail();

        const h = realm(ctx);
        const w = new DataWriter();
        w.writeU8(ST_OK);
        w.writeU32(MEM_KIB);
        w.writeU32(ITERS);
        w.writeU32(PAR);
        w.writeBytes(deriveSalt(h, username));
        w.writeBytes(evaluated);
        return Response.bytes(w.toBytes());
    }

    /** POST /auth/register/finish  body: str(username) str(email) bytes(pk) bytes(regProof)
     *  resp: u8(status) -- 0 = ok, 1 = username taken, 2 = email in use (never sent
     *  when confirmation is required; its owner is emailed instead). Verifies
     *  proof-of-possession before storing. When confirmation is required the
     *  account is stored UNCONFIRMED and emailed a confirm link; otherwise it is
     *  auto-confirmed. */
    @ratelimit(RateLimit.SlidingWindow, 5, 60)
    @post('/register/finish')
    public registerFinish(ctx: RouteContext): Response {
        const r = new DataReader(ctx.request.body);
        const username = r.readString();
        const email = r.readString();
        const pk = r.readBytes();
        const proof = r.readBytes();
        if (!r.ok) return fail();
        if (pk.length != AuthService.PUBLIC_KEY_LEN) return fail();
        if (username.length == 0 || username.length > 64 || username.startsWith('google_')) return fail();
        if (!isValidEmail(email)) return fail(); // format + length; a bypassing client stores nothing garbage

        // Proof-of-possession FIRST (before any existence check): the client
        // signed buildRegisterMessage with the matching secret key. Verifying up
        // front means register/finish is not a cheap PRE-crypto oracle for "is
        // this username/email registered" -- a probe must present a valid ML-DSA
        // PoP, not just a well-formed body.
        const regMsg = AuthService.buildRegisterMessage(username, pk);
        if (!AuthService.verifyRegister(pk, regMsg, proof)) return fail();

        // Every key below is scoped to this request's tenant realm: `bob` / an email
        // on domain A is a DIFFERENT account + index entry from the same on domain B.
        const h = realm(ctx);

        // Send the confirm email + store unconfirmed when EITHER flag is on
        // (AUTH_EMAIL_CONFIRMATION or the stricter AUTH_REQUIRE_EMAIL_CONFIRMATION).
        // Whether login is then BLOCKED is a separate check (requireConfirmation,
        // used in login/finish), so a domain can verify-at-register without gating.
        const mustConfirm = sendConfirmationEmail();
        const accountKey = new Username(h, username);
        let abandoned = AuthDb.accounts.getCurrentSnapshot(accountKey);
        if (abandoned != null && !abandoned.value.deleting &&
            (reservationExpired(abandoned.value) || this.wasDeleted(h, abandoned.value))) {
            // Nobody confirmed it in time, or a stale account row arrived after its deletion.
            // The permanent incarnation guard authorizes finishing its cleanup again.
            abandoned.value.deleting = true;
            if (!AuthDb.accounts.compareExchangeSnapshot(accountKey, abandoned, abandoned.value)) return fail();
            abandoned = new DocumentSnapshot<AuthAccount>(abandoned.value, abandoned.value.encode());
        }
        if (abandoned != null && abandoned.value.deleting) {
            this.finishDeletion(ctx, accountKey, abandoned);
            abandoned = null;
        }
        let a: AuthAccount;
        let registering: DocumentSnapshot<AuthAccount>;
        if (abandoned != null && abandoned.value.registering && abandoned.value.email == email &&
            ctEqual(abandoned.value.publicKey, pk)) {
            // The verified password proof authorizes resuming this exact pending
            // registration after a crash between account and email reservation.
            a = abandoned.value;
            registering = abandoned;
        } else {
            a = new AuthAccount();
            a.accountId = randomBytes(32);
            a.registering = true;
            a.username = username;
            a.email = email;
            a.emailConfirmed = !mustConfirm;
            if (requireConfirmation()) a.confirmBy = nowSecs() + CONFIRM_TTL_SECS;
            a.salt = deriveSalt(h, username);
            a.publicKey = pk;
            a.memKiB = MEM_KIB;
            a.iterations = ITERS;
            a.parallelism = PAR;
            a.toilUserId = ToilUserId.derive(pk, username, authDomain(ctx)).toBytes();
            if (!AuthDb.accounts.compareExchange(accountKey, null, a)) {
                return Response.bytes(new DataWriter().writeU8(ST_TAKEN).toBytes());
            }
            registering = new DocumentSnapshot<AuthAccount>(a, a.encode());
        }
        // Where the email must be confirmed, "check your inbox" is the whole answer: the
        // address's owner learns of the attempt by email and the caller learns nothing.
        // The account keeps only its username, gets no link, and expires unconfirmed.
        const ownsEmail = this.reserveEmail(new EmailKey(h, email), a);
        if (!ownsEmail && a.confirmBy == 0) {
            AuthDb.accounts.compareDeleteSnapshot(accountKey, registering);
            return Response.bytes(new DataWriter().writeU8(ST_EMAIL_TAKEN).toBytes());
        }

        SessionEpochs.activate(crypto.toHex(a.toilUserId), h);
        AuthMaintenance.index(h, a);
        if (ownsEmail) AuthService.__initializeRegistration(ToilUserId.fromBytes(a.toilUserId), username, email);
        a.registering = false;
        if (!AuthDb.accounts.compareExchangeSnapshot(accountKey, registering, a)) return fail();
        if (!ownsEmail) {
            // Once a day per address, so repeated attempts cannot flood its owner.
            if (RateLimitService.guardKeyed(EMAIL_EXISTS_RL_ROUTE, TWOFA_RL_STRATEGY, 1, 86400, h + '\x00' + email) == null)
                AuthEmail.exists(email, baseUrl(ctx));
        } else if (mustConfirm) {
            this.issueConfirmation(h, ctx, username, email, a);
        }
        return Response.bytes(new DataWriter().writeU8(ST_OK).toBytes());
    }

    /** POST /auth/confirm  body: bytes(rawToken)  resp: u8(0 ok | else fail)
     *  Consumes the one-time confirm token and marks the account confirmed. The
     *  emailed link points at the app page `/confirm?token=<hex>`, which POSTs the
     *  raw token here. */
    @ratelimit(RateLimit.SlidingWindow, 10, 60)
    @post('/confirm')
    public confirm(ctx: RouteContext): Response {
        const r = new DataReader(ctx.request.body);
        const raw = r.readBytes();
        if (!r.ok || raw.length == 0) return fail();
        const h = realm(ctx);
        // Consume FIRST (a replayed/expired token still burns), then validate. The
        // token id folds in `h`, so a confirm token minted on another domain misses.
        const rec = AuthDb.confirmTokens.getDelete(tokenId(h, raw));
        if (rec == null) return fail();
        if (nowSecs() >= rec.exp) return fail();
        const key = new Username(h, rec.username);
        const observed = AuthDb.accounts.getCurrentSnapshot(key);
        if (observed == null) return fail();
        const acct = observed.value;
        if (acct.deleting || acct.registering || this.wasDeleted(h, acct) || !ctEqual(rec.accountId, this.incarnation(acct))) return fail();
        if (!acct.emailConfirmed) {
            acct.emailConfirmed = true;
            if (!AuthDb.accounts.compareExchangeSnapshot(key, observed, acct)) return fail();
        }
        return Response.bytes(new DataWriter().writeU8(ST_OK).toBytes());
    }

    /** POST /auth/confirm/resend  body: str(email)  resp: generic 200 always.
     *  Re-issues a confirm link if that email maps to an unconfirmed account.
     *  Never reveals whether the email exists. */
    @ratelimit(RateLimit.SlidingWindow, 3, 300)
    @post('/confirm/resend')
    public confirmResend(ctx: RouteContext): Response {
        const r = new DataReader(ctx.request.body);
        const email = r.readString();
        if (!r.ok) return fail();
        const h = realm(ctx);
        const owner = AuthDb.emails.get(new EmailKey(h, email));
        if (owner != null) {
            const acct = this.account(new Username(h, owner.username));
            if (acct != null && acct.email == email && !acct.emailConfirmed) {
                this.issueConfirmation(h, ctx, owner.username, email, acct);
            }
        }
        return ackOk();
    }

    /** POST /auth/login/start  body: str(username) bytes(blinded)
     *  resp: bytes(cid) str(aud) u32(mem) u32(iters) u32(par) bytes(salt)
     *        bytes(nonce) u64(iat) u64(exp) bytes(evaluated)
     *  Anti-enumeration: ALWAYS OPRF-evaluates (real or decoy key from the same
     *  seed+username), returns a deterministic per-user salt + constant params,
     *  and a fresh challenge -- a known and an unknown user are indistinguishable. */
    @ratelimit(RateLimit.SlidingWindow, 5, 60)
    @post('/login/start')
    public loginStart(ctx: RouteContext): Response {
        const r = new DataReader(ctx.request.body);
        const username = r.readString();
        const blinded = r.readBytes();
        if (!r.ok) return fail();
        const evaluated = AuthService.oprfEvaluate(username, blinded);
        if (evaluated.length != AuthService.OPRF_ELEMENT_LEN) return fail();

        const h = realm(ctx);
        const known = this.account(new Username(h, username));
        const cid = pendingId(h, username);
        const nonce = randomBytes(32);
        const iat = nowSecs();
        const exp = iat + CHALLENGE_TTL_SECS;

        // Persist only for a real account; the response is identical either way,
        // and login/finish for an unknown user fails generically at consume. The
        // challenge key folds in `h`, so a challenge is bound to the login domain.
        if (known != null) {
            const c = new Challenge();
            c.cid = cid;
            c.username = username;
            c.nonce = nonce;
            c.iat = iat;
            c.exp = exp;
            const account = known;
            c.sessionEpoch = SessionEpochs.current(__toilEncodeAuthUser(this.stableUserId(ctx, h, username, account), username));
            c.sessionVersion = 3;
            c.accountId = this.incarnation(account);
            AuthDb.challenges.upsert(new ChallengeId(h, slotOf(cid)), c);
        }

        const w = new DataWriter();
        w.writeBytes(cid);
        w.writeString(aud());
        w.writeU32(MEM_KIB);
        w.writeU32(ITERS);
        w.writeU32(PAR);
        w.writeBytes(deriveSalt(h, username));
        w.writeBytes(nonce);
        w.writeU64(iat);
        w.writeU64(exp);
        w.writeBytes(evaluated);
        return Response.bytes(w.toBytes());
    }

    /** POST /auth/login/finish  body: bytes(cid) bytes(ct) bytes(sig)
     *  resp: u8(status) [+ bytes(sessionToken) bytes(serverConfirm)] + Set-Cookie
     *  status 2 = email not confirmed (when confirmation is required). */
    @ratelimit(RateLimit.SlidingWindow, 5, 60)
    @post('/login/finish')
    public loginFinish(ctx: RouteContext): Response {
        const r = new DataReader(ctx.request.body);
        const cid = r.readBytes();
        const ct = r.readBytes();
        const sig = r.readBytes();
        if (!r.ok) return fail();
        const h = realm(ctx);

        // 1. CONSUME FIRST: atomic fetch-and-delete. Unknown/used/expired => fail.
        //    The challenge is realm-keyed, so one minted on another domain misses.
        //    A guessed slot with another id must not consume someone's pending login.
        const challengeKey = new ChallengeId(h, slotOf(cid));
        const pending = AuthDb.challenges.getCurrentSnapshot(challengeKey);
        if (pending == null || !ctEqual(pending.value.cid, cid)) return fail();
        if (!AuthDb.challenges.compareDeleteSnapshot(challengeKey, pending)) return fail();
        const ch = pending.value;
        if (ch.sessionVersion != 3) return fail();
        if (nowSecs() >= ch.exp) return fail();

        // 2. Rebuild the message from OUR stored values + the client's ct (and
        //    the bound params + server key id), load the account key, verify.
        const acct = this.account(new Username(h, ch.username));
        if (acct == null || !ctEqual(ch.accountId, this.incarnation(acct))) return fail();
        const message = AuthService.buildLoginMessage(
            ch.username,
            aud(),
            cid,
            ch.nonce,
            ch.iat,
            ch.exp,
            ct,
            MEM_KIB,
            ITERS,
            PAR,
            AuthService.serverKemKeyId(),
        );
        if (!AuthService.verifyLogin(acct.publicKey, message, sig)) return fail();

        // 2b. Email-confirmation gate: a valid credential is not enough when the
        //     domain requires a confirmed email. Distinguishable status so the
        //     client can prompt "confirm your email / resend". Checked AFTER the
        //     signature so it is not an oracle for unconfirmed-account existence.
        if (awaitsConfirmation(acct)) {
            return Response.bytes(new DataWriter().writeU8(ST_UNCONFIRMED).toBytes());
        }

        // 3. Decapsulate (proves WE hold the KEM key), derive the session key K
        //    bound to the transcript, and build the confirmation tag the client
        //    verifies for mutual auth.
        const sharedSecret = AuthService.mlkemDecapsulate(ct);
        if (sharedSecret.length != AuthService.SHARED_SECRET_LEN) return fail();
        const transcriptHash = AuthService.sha256(message);
        const sessionKey = AuthService.deriveSessionKey(sharedSecret, transcriptHash);
        const confirm = AuthService.serverConfirmTag(sessionKey, transcriptHash);

        // 3c. SECOND-FACTOR GATE. If this account has 2FA enabled, DO NOT mint a
        //     session here. Mint a login 2FA challenge (method-agnostic lifecycle)
        //     and deliver the code (per-method), then return ST_TWOFA_REQUIRED
        //     WITH the serverConfirm tag (so the client still completes mutual auth
        //     and knows the server is genuine BEFORE it prompts for a code) and NO
        //     cookie. The challenge is stored in `twoFaLogins` (its own namespace,
        //     never resetTokens/confirmTokens). This runs AFTER the signature
        //     verify above, so it is not an oracle, and the login `Challenge` was
        //     already consumed (getDelete) at the top of this handler.
        const loginSettings = FactorRepository.read(h, this.factorName(acct), acct.twoFactorMethod,
            SessionEpochs.read(crypto.toHex(this.stableUserId(ctx, h, ch.username, acct, false))));
        const factorMethod = loginSettings.method;
        if (factorMethod != TWOFA_NONE) {
            const raw = pendingId(h, ch.username); // the twoFaId the client echoes to /2fa/verify
            const codeHash = factorMethod == TWOFA_TOTP ? new Uint8Array(1) : this.twoFaDeliver(
                h,
                factorMethod,
                ch.username,
                acct.email,
                'Your login code',
                'sign in',
            );
            if (codeHash.length == 0) return fail(); // unsupported/misconfigured method
            const c2 = new TwoFaChallenge();
            c2.id = raw;
            c2.username = ch.username;
            c2.accountId = ch.accountId;
            c2.method = factorMethod;
            c2.settingsRevision = loginSettings.revision;
            c2.encryptedSecret = loginSettings.encryptedSecret;
            c2.codeHash = codeHash;
            c2.exp = nowSecs() + TWOFA_TTL_SECS;
            c2.attempts = 0;
            c2.sessionEpoch = ch.sessionEpoch;
            c2.sessionVersion = 3;
            c2.targetMethod = TWOFA_NONE; // a LOGIN challenge changes no method on success
            AuthDb.twoFaLogins.upsert(new TwoFaId(h, slotOf(raw)), c2);

            const w2 = new DataWriter();
            w2.writeU8(ST_TWOFA_REQUIRED);
            w2.writeBytes(raw);
            w2.writeBytes(confirm); // mutual-auth tag: the client verifies the server first
            return Response.bytes(w2.toBytes()); // NO Set-Cookie: no session until 2FA verifies
        }

        // 4. Success: mint the session for whatever `@user` this program has (built-in or the app's own
        //    extended one). `__toilEncodeAuthUser` is injected by `--authUser`: it constructs the `@user`
        //    (app fields at their defaults), sets the reserved identity, and encodes it. The stable
        //    ToilUserId is derived from the login public key + username + tenant domain.
        const toilUserId = this.stableUserId(ctx, h, ch.username, acct);
        const userData = __toilEncodeAuthUser(toilUserId, ch.username);
        const w = new DataWriter();
        w.writeU8(ST_OK);
        w.writeBytes(userData); // opaque session token (the readable user payload)
        w.writeBytes(confirm);
        const resp = Response.bytes(w.toBytes());
        resp.setCookie(AuthService.mintSession(userData, AuthService.DEFAULT_SESSION_TTL_SECS, ch.sessionEpoch));
        resp.setCookie(AuthService.userCookie(userData, AuthService.DEFAULT_SESSION_TTL_SECS));
        return resp;
    }

    /** POST /auth/reset/request  body: str(email)  resp: generic 200 always.
     *  Mints a one-time reset token and emails a reset link IF the email maps to
     *  an account. Never reveals whether the email exists (always 200, always the
     *  same shape) — the standard non-enumerating "if that email exists, we sent
     *  a link" behaviour. */
    @ratelimit(RateLimit.SlidingWindow, 3, 300)
    @post('/reset/request')
    public resetRequest(ctx: RouteContext): Response {
        const r = new DataReader(ctx.request.body);
        const email = r.readString();
        if (!r.ok) return fail();
        const h = realm(ctx);
        const owner = AuthDb.emails.get(new EmailKey(h, email));
        const resetAccount: AuthAccount | null = owner == null ? null : this.account(new Username(h, owner.username));
        if (owner != null && resetAccount != null && resetAccount.email == email && resetAccount.googleSubject.length == 0) {
            // Invalidate this user's previous reset token (bound to one outstanding).
            const prev = AuthDb.resetTokenOf.getDelete(this.secondaryKey(h, resetAccount));
            if (prev != null) AuthDb.resetTokens.delete(prev);
            const raw = mintToken();
            const tid = tokenId(h, raw); // realm-bound: unredeemable on another domain
            const rec = new TokenRec();
            rec.username = owner.username;
            rec.accountId = this.incarnation(resetAccount);
            rec.exp = nowSecs() + RESET_TTL_SECS;
            AuthDb.resetTokens.create(tid, rec);
            // If a concurrent reset request won the pointer index, roll back the
            // token we just minted so exactly one stays outstanding (no orphan).
            if (!AuthDb.resetTokenOf.create(this.secondaryKey(h, resetAccount), tid)) {
                AuthDb.resetTokens.delete(tid);
            }
            // Token in the URL FRAGMENT, not the query string: a fragment is never
            // sent to the server (so it can't land in edge/CDN access logs) nor in
            // the Referer header. The reset page reads it client-side from
            // location.hash and should history.replaceState() to scrub it.
            const link = baseUrl(ctx) + '/reset#token=' + crypto.toHex(raw);
            this.sendResetEmail(email, link);
        }
        return ackOk();
    }

    /** POST /auth/reset/start  body: bytes(rawToken) bytes(blinded)
     *  resp: u8(0) str(username) u32(mem) u32(iters) u32(par) bytes(salt) bytes(evaluated)
     *  PEEKS the reset token (does not consume it — that happens at finish),
     *  returns the account's username + KDF params + the OPRF evaluation of the
     *  NEW blinded password so the client can derive the new keypair. A bad or
     *  expired token fails generically. */
    @ratelimit(RateLimit.SlidingWindow, 5, 60)
    @post('/reset/start')
    public resetStart(ctx: RouteContext): Response {
        const r = new DataReader(ctx.request.body);
        const raw = r.readBytes();
        const blinded = r.readBytes();
        if (!r.ok || raw.length == 0) return fail();
        const h = realm(ctx);
        const rec = AuthDb.resetTokens.get(tokenId(h, raw));
        if (rec == null) return fail();
        if (nowSecs() >= rec.exp) return fail();
        const evaluated = AuthService.oprfEvaluate(rec.username, blinded);
        if (evaluated.length != AuthService.OPRF_ELEMENT_LEN) return fail();

        const w = new DataWriter();
        w.writeU8(ST_OK);
        w.writeString(rec.username);
        w.writeU32(MEM_KIB);
        w.writeU32(ITERS);
        w.writeU32(PAR);
        w.writeBytes(deriveSalt(h, rec.username));
        w.writeBytes(evaluated);
        return Response.bytes(w.toBytes());
    }

    /** POST /auth/reset/finish  body: bytes(rawToken) bytes(newPk) bytes(regProof)
     *  resp: u8(0 ok | else fail). CONSUMES the reset token, verifies a fresh
     *  proof-of-possession over the NEW public key, and overwrites the account's
     *  stored publicKey (a reset is an authorized re-register; only the derived
     *  ML-DSA key changes). */
    @ratelimit(RateLimit.SlidingWindow, 5, 60)
    @post('/reset/finish')
    public resetFinish(ctx: RouteContext): Response {
        const r = new DataReader(ctx.request.body);
        const raw = r.readBytes();
        const pk = r.readBytes();
        const proof = r.readBytes();
        if (!r.ok || raw.length == 0) return fail();
        if (pk.length != AuthService.PUBLIC_KEY_LEN) return fail();
        const h = realm(ctx);
        // Consume FIRST (single use), then validate. Realm-bound token id: a reset
        // token from another domain hashes to a different key and misses here.
        const rec = AuthDb.resetTokens.getDelete(tokenId(h, raw));
        if (rec == null) return fail();
        if (nowSecs() >= rec.exp) return fail();
        const key = new Username(h, rec.username);
        const observed = AuthDb.accounts.getCurrentSnapshot(key);
        if (observed == null) return fail();
        const acct = observed.value;
        if (acct.deleting || acct.registering || this.wasDeleted(h, acct) || !ctEqual(rec.accountId, this.incarnation(acct))) return fail();

        const regMsg = AuthService.buildRegisterMessage(rec.username, pk);
        if (!AuthService.verifyRegister(pk, regMsg, proof)) return fail();

        // Overwrite ONLY the login verifier. Salt/params are deterministic
        // constants (unchanged); a successful reset also implies email ownership,
        // so confirm the account while we are here.
        const stableId = this.stableUserId(ctx, h, rec.username, acct, false);
        acct.toilUserId = stableId;
        if (acct.accountId.length == 0) acct.legacyFactors = true;
        acct.accountId = this.incarnation(acct);
        acct.publicKey = pk;
        acct.emailConfirmed = true;
        // Before the change: no earlier session acts once the new password exists. Stopping
        // here leaves the old password in place. After it: ends a sign-in made with the old
        // password in between.
        const userKey = crypto.toHex(stableId);
        SessionEpochs.revokeId(userKey, h, true);
        if (!AuthDb.accounts.compareExchangeSnapshot(key, observed, acct)) return fail();
        SessionEpochs.revokeId(userKey, h, true);
        return Response.bytes(new DataWriter().writeU8(ST_OK).toBytes());
    }

    /** The account's STABLE ToilUserId, persisted at registration (so reset never
     *  changes it). An empty stored id is derived once, persisted, and indexed. */
    private stableUserId(ctx: RouteContext, h: string, username: string, acct: AuthAccount, persist: bool = true): Uint8Array {
        if (acct.toilUserId.length > 0) {
            if (persist && !acct.deleting) AuthMaintenance.index(h, acct);
            return acct.toilUserId;
        }
        const uid = ToilUserId.derive(acct.publicKey, username, authDomain(ctx)).toBytes();
        if (!persist || acct.deleting) return uid;
        const key = new Username(h, username);
        const observed = AuthDb.accounts.getCurrentSnapshot(key);
        if (observed == null || observed.value.deleting || observed.value.registering ||
            !ctEqual(this.incarnation(observed.value), this.incarnation(acct)) || this.wasDeleted(h, observed.value))
            throw new Error('Account identity temporarily unavailable');
        if (observed.value.toilUserId.length != 0) {
            acct.toilUserId = observed.value.toilUserId;
            AuthMaintenance.index(h, acct);
            return acct.toilUserId;
        }
        observed.value.toilUserId = uid;
        if (!AuthDb.accounts.compareExchangeSnapshot(key, observed, observed.value))
            throw new Error('Account identity changed; retry sign-in');
        acct.toilUserId = uid;
        AuthMaintenance.index(h, acct);
        return uid;
    }

    private reserveEmail(key: EmailKey, acct: AuthAccount): bool {
        const desired = new EmailOwner(acct.username, acct.accountId);
        if (AuthDb.emails.compareExchange(key, null, desired)) return true;
        const reserved = AuthDb.emails.getCurrentSnapshot(key);
        if (reserved == null) {
            if (Db.lastError() != DbError.None) throw new Error('Email index temporarily unavailable');
            return AuthDb.emails.compareExchange(key, null, desired);
        }
        if (reserved.value.username == acct.username && ctEqual(reserved.value.accountId, acct.accountId)) return true;
        // A deleted owner's index may arrive late from a replica, or survive an
        // interrupted registration. Reclaim only if its authoritative account
        // no longer owns this email. Preserve reservations for pending accounts.
        const prior = AuthDb.accounts.getCurrentSnapshot(new Username(key.host, reserved.value.username));
        if (prior == null && Db.lastError() != DbError.None) throw new Error('Email owner temporarily unavailable');
        if (prior != null && !prior.value.deleting && prior.value.email == key.email && !this.wasDeleted(key.host, prior.value)) {
            const ownerMatches = reserved.value.accountId.length == 0
                ? prior.value.accountId.length == 0 || prior.value.legacyFactors
                : ctEqual(reserved.value.accountId, this.incarnation(prior.value));
            if (ownerMatches) {
                // An email nobody confirmed proves nothing. It gives way once its time is
                // up, and at once to an identity whose provider vouches for the address.
                const proven = acct.googleSubject.length != 0 && acct.emailConfirmed;
                if (!reservationExpired(prior.value) &&
                    !(proven && prior.value.confirmBy != 0 && !prior.value.emailConfirmed)) return false;
                // It was never signed in to. Registering its username finishes the cleanup.
                const released = prior.value;
                released.deleting = true;
                if (!AuthDb.accounts.compareExchangeSnapshot(new Username(key.host, released.username), prior, released))
                    return false;
            }
        }
        if (!AuthDb.emails.compareDeleteSnapshot(key, reserved)) return false;
        return AuthDb.emails.compareExchange(key, null, desired);
    }

    private account(key: Username): AuthAccount | null {
        const observed = AuthDb.accounts.getCurrentSnapshot(key);
        if (observed == null) {
            if (Db.lastError() != DbError.None) throw new Error('Account temporarily unavailable');
            return null;
        }
        if (observed.value.deleting || observed.value.registering || this.wasDeleted(key.host, observed.value)) return null;
        return observed.value;
    }

    private wasDeleted(host: string, acct: AuthAccount): bool {
        return AuthMaintenance.wasDeleted(host, acct);
    }

    private incarnation(acct: AuthAccount): Uint8Array {
        return AuthMaintenance.incarnation(acct);
    }

    private factorName(acct: AuthAccount): string {
        if (acct.googleSubject.length != 0) return 'google:' + base64UrlEncode(acct.accountId);
        return acct.accountId.length == 0 || acct.legacyFactors ? acct.username : acct.username + '\x00' + crypto.toHex(acct.accountId);
    }

    private secondaryKey(host: string, acct: AuthAccount): Username {
        return new Username(host, acct.username + '\x00' + crypto.toHex(this.incarnation(acct)));
    }

    private finishDeletion(ctx: RouteContext, key: Username, observed: DocumentSnapshot<AuthAccount>): bool {
        return AuthMaintenance.finishDeletion(key, observed,
            this.stableUserId(ctx, key.host, observed.value.username, observed.value, false));
    }

    /** Delete the authenticated sign-in account, freeing username and email.
     * App-owned data should be cleaned by the application before this request. */
    @auth
    @post('/delete')
    public deleteAccount(ctx: RouteContext): Response {
        if (!deleteAccountEnabled()) return Response.text('not found\n', 404);
        const user = AuthService.getUser();
        if (user == null) return fail();
        const h = realm(ctx);
        const key = new Username(h, user.username);
        let observed = AuthDb.accounts.getCurrentSnapshot(key);
        if (observed == null || !ctEqual(this.stableUserId(ctx, h, user.username, observed.value, false), user.toilUserId)) return fail();
        if (!observed.value.deleting) {
            const acct = observed.value;
            acct.deleting = true;
            if (!AuthDb.accounts.compareExchangeSnapshot(key, observed, acct)) return fail();
            observed = new DocumentSnapshot<AuthAccount>(acct, acct.encode());
        }
        if (!this.finishDeletion(ctx, key, observed)) return fail();
        const response = Response.bytes(new DataWriter().writeU8(ST_OK).toBytes());
        response.setCookie(AuthService.clearSession());
        response.setCookie(AuthService.clearUserCookie());
        return response;
    }

    /** GET /auth/me  (@auth: 401 without a valid session) -> the typed user
     *  (bytes(toilUserId) str(username)). `AuthService.getUser()` is auto-typed
     *  to the built-in `@user` with no type argument. */
    @auth
    @get('/me')
    public me(_ctx: RouteContext): Response {
        const u = AuthService.getUser();
        if (u == null) return Response.text('no session\n', 401);
        const w = new DataWriter();
        w.writeBytes(u.toilUserId);
        w.writeString(u.username);
        return Response.bytes(w.toBytes());
    }

    /** POST /auth/logout  (@auth) -> clears both the signed session and the
     *  readable companion cookie. */
    @auth
    @post('/logout')
    public logout(_ctx: RouteContext): Response {
        AuthService.revokeSession();
        const resp = Response.text('bye\n', 200);
        resp.setCookie(AuthService.clearSession());
        resp.setCookie(AuthService.clearUserCookie());
        return resp;
    }

    /** Revoke all sessions, including a copied cookie and pending pre-revocation logins. */
    @auth
    @post('/logout-all')
    public logoutAll(_ctx: RouteContext): Response {
        AuthService.revokeUserSessions(AuthService.getSessionBytes()!);
        const resp = Response.text('bye\n', 200);
        resp.setCookie(AuthService.clearSession());
        resp.setCookie(AuthService.clearUserCookie());
        return resp;
    }

    /** POST /auth/2fa/verify  body: bytes(twoFaId) str(code)
     *  resp: u8(status) [+ bytes(userData)] + Set-Cookie on success.
     *  The SECOND factor of a 2FA login: consumes the login challenge minted by
     *  login/finish and, on success, mints the session (the FIRST point a cookie
     *  is set for a 2FA account). NOT @auth (there is no session yet). The
     *  challenge is looked up in `twoFaLogins` ONLY, so a reset/confirm token can
     *  never be presented here. Single-use, attempt-limited, TTL'd, rate-limited. */
    @ratelimit(RateLimit.SlidingWindow, 5, 60)
    @post('/2fa/verify')
    public twoFaVerify(ctx: RouteContext): Response {
        if (ctx.request.body.length > 128) return fail();
        const r = new DataReader(ctx.request.body);
        const id = r.readBytes();
        const code = r.readString();
        if (!r.ok || id.length != 16) return fail();
        const h = realm(ctx);

        const key = new TwoFaId(h, slotOf(id));
        // PEEK (not consume): a wrong guess must NOT burn the challenge (a typo
        // would otherwise lock the user out) until the attempt cap is reached.
        const observed = AuthDb.twoFaLogins.getCurrentSnapshot(key);
        if (observed == null) return fail();
        const ch = observed.value;
        if (!ctEqual(ch.id, id)) return fail();
        if (ch.sessionVersion != 3) return fail(); // reject pre-upgrade pending logins
        if (nowSecs() >= ch.exp || ch.attempts >= TWOFA_MAX_ATTEMPTS) {
            AuthDb.twoFaLogins.compareDeleteSnapshot(key, observed); // never delete a replacement
            return fail();
        }
        // Only extant, unexpired challenges allocate a keyed limiter entry.
        // Random identifiers must not populate persistent limiter state.
        // RACE-FREE attempt cap: count this guess against a host-side EXACT
        // limiter keyed on THIS challenge (the twoFaId), not the peer IP. Unlike
        // the `ch.attempts` get+patch below, this is atomic across all workers,
        // so a concurrent many-IP attacker cannot exceed TWOFA_MAX_ATTEMPTS
        // guesses against one code. Denied -> 429 (Retry-After); the challenge is
        // left for its TTL to reap. Key = realm + twoFaId hex (the edge limiter is
        // already per-host; the prefix keeps dev parity + isolates per domain).
        const rl = RateLimitService.guardKeyed(
            TWOFA_VERIFY_RL_ROUTE,
            TWOFA_RL_STRATEGY,
            TWOFA_MAX_ATTEMPTS as i32,
            TWOFA_TTL_SECS as i32,
            h + '\x00' + crypto.toHex(id),
        );
        if (rl != null) return rl;

        // Bound guesses across every pending login, even when source IPs differ. Only sign-ins
        // that passed the password reach this, and nothing but this endpoint counts the email
        // limit: existing sessions and a password reset, which ends the attack, stay available.
        const accountLimit = RateLimitService.guardKeyed(
            ch.method == TWOFA_TOTP ? TOTP_ACCOUNT_RL_ROUTE : EMAIL_CODE_ACCOUNT_RL_ROUTE, TWOFA_RL_STRATEGY,
            5, 60, h + '\x00' + base64UrlEncode(ch.accountId));
        if (accountLimit != null) return accountLimit;
        const step = ch.method == TWOFA_TOTP ? Authenticator.match(this.totpBinding(h, ch.accountId), ch.encryptedSecret, code) : 0;
        if (ch.method == TWOFA_TOTP ? step == 0 : !this.twoFaVerifyCode(h, ch.username, code, ch)) {
            // Wrong code: count the attempt; delete the challenge once the cap is
            // hit so a burned-out challenge cannot be ground further.
            ch.attempts = ch.attempts + 1;
            if (ch.attempts >= TWOFA_MAX_ATTEMPTS) AuthDb.twoFaLogins.compareDeleteSnapshot(key, observed);
            else AuthDb.twoFaLogins.compareExchangeSnapshot(key, observed, ch);
            return fail();
        }

        // SUCCESS: consume-once, then mint the session EXACTLY like login/finish.
        if (ch.method == TWOFA_TOTP && !Authenticator.consume(h, ch.encryptedSecret, step)) return fail();
        if (!AuthDb.twoFaLogins.compareDeleteSnapshot(key, observed)) return fail();
        const consumed = ch;
        const acct = this.account(new Username(h, ch.username));
        if (acct == null || !ctEqual(consumed.accountId, this.incarnation(acct))) return fail();
        const toilUserId = this.stableUserId(ctx, h, ch.username, acct);
        const state = SessionEpochs.read(crypto.toHex(toilUserId));
        const currentSettings = FactorRepository.read(h, this.factorName(acct), acct.twoFactorMethod, state);
        if (currentSettings.revision != consumed.settingsRevision || currentSettings.method != consumed.method ||
            state.revision != ch.sessionEpoch) return fail();
        const userData = __toilEncodeAuthUser(toilUserId, ch.username);
        const w = new DataWriter();
        w.writeU8(ST_OK);
        w.writeBytes(userData);
        const resp = Response.bytes(w.toBytes());
        resp.setCookie(AuthService.mintSession(userData, AuthService.DEFAULT_SESSION_TTL_SECS, ch.sessionEpoch));
        resp.setCookie(AuthService.userCookie(userData, AuthService.DEFAULT_SESSION_TTL_SECS));
        return resp;
    }

    /** POST /auth/2fa/setup  (@auth)  body: u8(targetMethod)  resp: u8(ST_OK)
     *  Begin enabling or disabling 2FA for the SESSION user. Delivers a proof code
     *  and stores a setup challenge in `twoFaSetup` (keyed by username = one
     *  outstanding per user); /auth/2fa/setup/verify confirms it. ENABLE proves
     *  control of the NEW method (deliver via targetMethod). DISABLE proves control
     *  of the CURRENT method (deliver via account.twoFactorMethod) before the
     *  factor is removed - anti-hijack. Always a generic ST_OK. */
    @auth
    @ratelimit(RateLimit.SlidingWindow, 5, 60)
    @post('/2fa/setup')
    public twoFaSetup(_ctx: RouteContext): Response {
        if (_ctx.request.body.length > 128) return fail();
        const r = new DataReader(_ctx.request.body);
        const targetMethod = r.readU8();
        if (!twoFactorSetupEnabled() && (!r.ok || targetMethod != TWOFA_NONE))
            return Response.text('not found\n', 404);
        if (!r.ok) return fail();
        if (!isKnownTwoFaMethod(targetMethod)) return fail();
        const u = AuthService.getUser();
        if (u == null) return fail();
        const h = realm(_ctx);
        const acct = this.account(new Username(h, u.username));
        if (acct == null) return fail();

        const settings = FactorRepository.read(h, this.factorName(acct), acct.twoFactorMethod, AuthService.__sessionState());
        // Switching an enabled factor also requires its proof; a stolen session is insufficient.
        if (targetMethod != TWOFA_NONE && settings.method != TWOFA_NONE) {
            const currentCode = r.readString();
            if (settings.method == TWOFA_TOTP) {
                const accountLimit = RateLimitService.guardKeyed(TOTP_ACCOUNT_RL_ROUTE, TWOFA_RL_STRATEGY,
                    5, 60, h + '\x00' + base64UrlEncode(this.incarnation(acct)));
                if (accountLimit != null) return accountLimit;
            }
            if (!r.ok || settings.method != TWOFA_TOTP || !Authenticator.consume(h, settings.encryptedSecret,
                Authenticator.match(this.totpBinding(h, this.incarnation(acct)), settings.encryptedSecret, currentCode))) return fail();
        }
        // Disabling when 2FA is already off: nothing to prove; generic ST_OK.
        if (targetMethod == TWOFA_NONE && settings.method == TWOFA_NONE) {
            return Response.bytes(new DataWriter().writeU8(ST_OK).toBytes());
        }

        // Which method delivers the PROOF code:
        //   ENABLE  (targetMethod != NONE): the NEW method (prove you control it).
        //   DISABLE (targetMethod == NONE): the CURRENT method (prove you still
        //     hold the existing factor before it is removed).
        const deliverMethod: u8 = targetMethod != TWOFA_NONE ? targetMethod : settings.method;
        // Action phrase for the 2FA email body (the `{action}` token): enabling proves the
        // new factor, disabling proves the current one before it is removed.
        const twoFaAction: string =
            targetMethod != TWOFA_NONE
                ? 'enable two-factor authentication'
                : 'turn off two-factor authentication';
        const codeHash = deliverMethod == TWOFA_TOTP ? new Uint8Array(1) : this.twoFaDeliver(
            h,
            deliverMethod,
            u.username,
            acct.email,
            'Your verification code',
            twoFaAction,
        );
        if (codeHash.length == 0) return fail(); // unsupported deliver method

        const c = new TwoFaChallenge();
        c.username = u.username;
        c.accountId = this.incarnation(acct);
        c.settingsRevision = settings.revision;
        c.sessionVersion = 3;
        c.sessionEpoch = AuthService.sessionGeneration();
        c.method = deliverMethod;
        let enrollmentSecret = '';
        if (deliverMethod == TWOFA_TOTP) {
            if (targetMethod == TWOFA_TOTP) {
                const secret = randomBytes(20);
                enrollmentSecret = Authenticator.base32(secret);
                c.encryptedSecret = Authenticator.seal(this.totpBinding(h, c.accountId), secret);
                secret.fill(0);
            } else c.encryptedSecret = settings.encryptedSecret;
        }
        c.codeHash = codeHash;
        c.exp = nowSecs() + TWOFA_TTL_SECS;
        c.attempts = 0;
        c.targetMethod = targetMethod; // what to set account.twoFactorMethod to on success
        // One outstanding setup challenge per user: overwrite any prior.
        AuthDb.twoFaSetup.upsert(this.secondaryKey(h, acct), c);
        const response = Response.bytes(new DataWriter().writeU8(ST_OK).writeString(enrollmentSecret).toBytes());
        response.setHeader('cache-control', 'no-store');
        return response;
    }

    /** POST /auth/2fa/setup/verify  (@auth)  body: str(code)  resp: u8(ST_OK)
     *  Confirms a pending /auth/2fa/setup challenge for the SESSION user: on a
     *  correct code, sets account.twoFactorMethod = challenge.targetMethod (enable
     *  OR disable) and consumes the challenge. Same single-use + attempt-limit +
     *  TTL as /auth/2fa/verify. */
    @auth
    @ratelimit(RateLimit.SlidingWindow, 5, 60)
    @post('/2fa/setup/verify')
    public twoFaSetupVerify(_ctx: RouteContext): Response {
        if (_ctx.request.body.length > 128) return fail();
        const r = new DataReader(_ctx.request.body);
        const code = r.readString();
        if (!r.ok) return fail();
        const u = AuthService.getUser();
        if (u == null) return fail();
        const h = realm(_ctx);

        const accountKey = new Username(h, u.username);
        const current = this.account(accountKey);
        if (current == null) return fail();
        const key = this.secondaryKey(h, current);
        const observed = AuthDb.twoFaSetup.getCurrentSnapshot(key);
        if (observed == null) return twoFactorSetupEnabled() ? fail() : Response.text('not found\n', 404);
        const ch = observed.value;
        if (!twoFactorSetupEnabled() && ch.targetMethod != TWOFA_NONE)
            return Response.text('not found\n', 404);
        // RACE-FREE attempt cap for the setup challenge (same rationale as
        // /2fa/verify): an atomic host-side limiter keyed on the session user, so
        // the `ch.attempts` get+patch below cannot be out-raced by concurrent
        // submissions. @auth-gated, so lower risk than login, but fixed alike.
        const srl = RateLimitService.guardKeyed(
            TWOFA_SETUP_RL_ROUTE,
            TWOFA_RL_STRATEGY,
            TWOFA_MAX_ATTEMPTS as i32,
            TWOFA_TTL_SECS as i32,
            h + '\x00' + u.username,
        );
        if (srl != null) return srl;

        if (ch.sessionVersion != 3 || AuthService.sessionGeneration() != ch.sessionEpoch) return fail();
        if (nowSecs() >= ch.exp || ch.attempts >= TWOFA_MAX_ATTEMPTS) {
            AuthDb.twoFaSetup.compareDeleteSnapshot(key, observed);
            return fail();
        }
        const step = ch.method == TWOFA_TOTP ? Authenticator.match(this.totpBinding(h, ch.accountId), ch.encryptedSecret, code) : 0;
        if (ch.method == TWOFA_TOTP ? step == 0 : !this.twoFaVerifyCode(h, ch.username, code, ch)) {
            ch.attempts = ch.attempts + 1;
            if (ch.attempts >= TWOFA_MAX_ATTEMPTS) AuthDb.twoFaSetup.compareDeleteSnapshot(key, observed);
            else AuthDb.twoFaSetup.compareExchangeSnapshot(key, observed, ch);
            return fail();
        }

        // SUCCESS: consume-once + apply the method change.
        if (ch.method == TWOFA_TOTP) {
            const accepted = ch.targetMethod == TWOFA_TOTP ? Authenticator.initialize(h, ch.encryptedSecret, step) :
                Authenticator.consume(h, ch.encryptedSecret, step);
            if (!accepted) return fail();
        }
        if (!AuthDb.twoFaSetup.compareDeleteSnapshot(key, observed)) return fail();
        const consumed = ch;
        const acct = current;
        if (!ctEqual(consumed.accountId, this.incarnation(acct))) return fail();
        if (!AuthService.__changeFactor(h, this.factorName(acct), consumed.settingsRevision, consumed.targetMethod,
            consumed.targetMethod == TWOFA_TOTP ? consumed.encryptedSecret : new Uint8Array(0))) return fail();
        const response = Response.bytes(new DataWriter().writeU8(ST_OK).toBytes());
        response.setCookie(AuthService.clearSession());
        response.setCookie(AuthService.clearUserCookie());
        return response;
    }

    /** GET /auth/2fa/status  (@auth)  resp: u8(method)  (0 = off, 1 = email, ...)
     *  The session user's current 2FA method, so the UI can show state. */
    @auth
    @get('/2fa/status')
    public twoFaStatus(_ctx: RouteContext): Response {
        const u = AuthService.getUser();
        if (u == null) return fail();
        const h = realm(_ctx);
        const acct = this.account(new Username(h, u.username));
        if (acct == null) return fail();
        return Response.bytes(new DataWriter().writeU8(FactorRepository.read(h, this.factorName(acct), acct.twoFactorMethod, AuthService.__sessionState()).method).toBytes());
    }

    /**
     * PER-METHOD 2FA DELIVERY. Generates and delivers a fresh code for `method`
     * and returns the codeHash to persist for the later verify; returns an EMPTY
     * array for an unsupported method (the caller fails closed). The plaintext
     * code never leaves this method.
     *
     * >>> ADD A METHOD HERE: a new `case TWOFA_TOTP:` returns the codeHash/secret
     *     binding WITHOUT emailing (the code is the authenticator's own output),
     *     and pairs with a `case TWOFA_TOTP` in {@link twoFaVerifyCode}. The
     *     lifecycle and the login/setup wiring do NOT change. <<<
     */
    private totpBinding(host: string, accountId: Uint8Array): Uint8Array {
        const prefix = Uint8Array.wrap(String.UTF8.encode('toil-totp-v1:' + host + '\x00'));
        const binding = new Uint8Array(prefix.length + accountId.length);
        binding.set(prefix); binding.set(accountId, prefix.length); return binding;
    }

    private twoFaDeliver(
        host: string,
        method: u8,
        username: string,
        email: string,
        subject: string,
        action: string,
    ): Uint8Array {
        switch (method) {
            case TWOFA_EMAIL: {
                const code = randomCode(TWOFA_DIGITS);
                // Subject + action phrase are contextual (login vs enable/disable 2FA), so
                // AuthController owns them; the body/html come from the generated
                // `AuthEmail` (built-in default, or an `emails/auth-2fa.tsx` override
                // filling `{code}` and `{action}`). The send is DETACHED (constant-time,
                // no provider-RTT parking), which the override cannot lose (sendDetached).
                AuthEmail.twofa(email, code, subject, action);
                return twoFaCodeHash(host, username, code);
            }
            // Authenticator challenges carry an encrypted secret rather than a delivered code hash.
            default:
                return new Uint8Array(0);
        }
    }

    /**
     * PER-METHOD 2FA VERIFICATION: `true` iff `code` satisfies `challenge` for its
     * method. The method-agnostic lifecycle (peek / attempt-limit / TTL / consume)
     * lives in the endpoints; only the CODE CHECK is per-method here.
     *
     * >>> ADD A METHOD HERE: a new `case TWOFA_TOTP:` runs a TOTP check against the
     *     stored secret binding. <<<
     */
    private twoFaVerifyCode(
        host: string,
        username: string,
        code: string,
        challenge: TwoFaChallenge,
    ): bool {
        switch (challenge.method) {
            case TWOFA_EMAIL:
                // Constant-time compare of the two 32-byte SHA-256 hashes.
                return ctEqual(twoFaCodeHash(host, username, code), challenge.codeHash);
            case TWOFA_TOTP:
                return Authenticator.match(this.totpBinding(host, challenge.accountId), challenge.encryptedSecret, code) != 0;
            default:
                return false;
        }
    }

    /** Mint a confirm token for `username`/`email` and email the confirm link.
     *  Best-effort: a failed send is not fatal (the user can resend).
     *
     *  Uses the DETACHED (non-suspending) send: `confirm/resend` returns the same
     *  generic 200 whether or not the email maps to an account, but on the edge a
     *  suspending `EmailService.send` would park the "account exists" path for the
     *  mailer's provider RTT while the miss path returned instantly — a trivially
     *  measurable email-enumeration timing oracle. `sendDetached` queues in
     *  constant time, equalizing both paths. (Residual: on the exists path the
     *  token mint above still does a sub-ms ToilDB write the miss path skips; a
     *  fully constant-time guarantee would also equalize that DB work.) */
    private issueConfirmation(
        host: string,
        ctx: RouteContext,
        username: string,
        email: string,
        account: AuthAccount,
    ): void {
        // Invalidate this user's previous confirm token (bound to one outstanding).
        const prev = AuthDb.confirmTokenOf.getDelete(this.secondaryKey(host, account));
        if (prev != null) AuthDb.confirmTokens.delete(prev);
        const raw = mintToken();
        const tid = tokenId(host, raw); // realm-bound token id (see tokenId)
        const rec = new TokenRec();
        rec.username = username;
        rec.accountId = this.incarnation(account);
        rec.exp = nowSecs() + CONFIRM_TTL_SECS;
        AuthDb.confirmTokens.create(tid, rec);
        // If a concurrent request won the pointer index, roll back the token we
        // just minted so exactly one stays outstanding (no orphan).
        if (!AuthDb.confirmTokenOf.create(this.secondaryKey(host, account), tid)) {
            AuthDb.confirmTokens.delete(tid);
        }
        // Token in the URL FRAGMENT (see resetRequest): kept out of server/CDN
        // logs and the Referer header; the confirm page reads it from location.hash.
        const link = baseUrl(ctx) + '/confirm#token=' + crypto.toHex(raw);
        // The built-in confirm email, or an `emails/auth-confirm.tsx` override filling
        // `{link}`. DETACHED (non-suspending) send: constant-time, no provider-RTT
        // parking on the "account exists" path (see the enumeration note on this
        // method); AuthEmail.confirm uses sendDetached, so an override keeps that.
        AuthEmail.confirm(email, link);
    }

    /** Email a password-reset link. Best-effort (the request path already
     *  returned a generic 200).
     *
     *  Uses the DETACHED (non-suspending) send for the SAME anti-enumeration
     *  reason as {@link issueConfirmation}: `/reset/request` always returns a
     *  generic 200, so the send must not make the "email exists" path park for the
     *  provider RTT (a timing oracle). `sendDetached` queues in constant time.
     *  (Residual: the reset-token mint on the exists path still does a sub-ms
     *  ToilDB write the miss path skips.) */
    private sendResetEmail(email: string, link: string): void {
        // The built-in reset email, or an `emails/auth-reset.tsx` override filling
        // `{link}`. DETACHED (non-suspending) send: constant-time, closes the
        // reset-request email-enumeration timing oracle (see the note above);
        // AuthEmail.reset uses sendDetached, so an override keeps that property.
        AuthEmail.reset(email, link);
    }
}
