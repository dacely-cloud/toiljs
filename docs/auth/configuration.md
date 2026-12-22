# Configuring auth for production

Built-in auth runs locally with **zero configuration**, it falls back to published, insecure DEV secrets
so `toiljs dev` Just Works. **A deployment MUST replace all three secrets and pin its KEM key.** This page
is the checklist.

## The secrets

Auth reads these from the tenant environment store (locally, `.env.secrets`; on the edge, the per-host
secure env). They resolve **lazily** the first time auth runs, so no startup wiring is needed.

| Key | What it is | Dev fallback |
| --- | --- | --- |
| `AUTH_SESSION_SECRET` | HMAC-SHA256 key that signs the session cookie. Must be identical on every edge instance (a cookie minted anywhere must verify everywhere). | a public constant, **anyone can forge a session** |
| `AUTH_OPRF_SEED` | Master seed for the per-user OPRF salt key. Rotating it invalidates every password (users must re-register). | a hashed public constant |
| `AUTH_KEM_SK` | The server's ML-KEM-768 **secret** key (hex). Its public half is what the client encapsulates to. | a pinned dev key pair |

```bash
# .env.secrets   (gitignored; mode 0600 on the edge, NEVER under hosts/, NEVER in the .wasm)
AUTH_SESSION_SECRET=…64 hex chars (32 bytes)…
AUTH_OPRF_SEED=…64 hex chars (32 bytes)…
AUTH_KEM_SK=…hex of an ML-KEM-768 secret key…
```

### Generating them

Run this from your project root (or pass `--root <dir>`):

```bash
toiljs generate auth
```

The command saves `AUTH_SESSION_SECRET`, `AUTH_OPRF_SEED`, and `AUTH_KEM_SK` in
`.env.secrets` with mode `0600`, and the matching `VITE_AUTH_KEM_PUBLIC_KEY` in `.env`.
It adds both files to `.gitignore`, preserves unrelated settings, and does not print credentials.
Rerunning preserves existing keys and restores a missing public key from `AUTH_KEM_SK`.
Invalid, empty, or mismatched existing credentials cause an error without changing the env files.
There is no automatic rotation: changing the OPRF seed invalidates passwords, and changing the
session secret invalidates sessions. Back up the private file securely.

For toil-backend, merge the private settings into `/run/toil/env/<host>.env.secrets`
(or the directory selected by `TOIL_ENV_DIR`). If using database-backed env settings, run
`toil env sync <host>` with the production configuration after editing the files.
The **public** key must also be present in the project `.env` on the machine running the frontend
build. Backend runtime env files do not supply Vite's build-time variables. Rebuild and deploy
the client with its matching key; the command does not edit your client code or deploy anything.

To generate keys manually instead:

`AUTH_SESSION_SECRET` and `AUTH_OPRF_SEED` are just 32 random bytes each:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

`AUTH_KEM_SK` is an ML-KEM-768 key pair. Generate it and keep BOTH halves, the secret goes in the env, the
public half is pinned in the client (next section):

```ts
import { ml_kem768 } from '@dacely/noble-post-quantum/ml-kem';
const { secretKey, publicKey } = ml_kem768.keygen();
console.log('AUTH_KEM_SK =', Buffer.from(secretKey).toString('hex'));
console.log('client serverKemPublicKey =', Buffer.from(publicKey).toString('hex'));
```

## Pin the client's KEM public key

The browser must know the server's genuine KEM public key to run the mutual-auth handshake, this is the
anti-phishing anchor. The `toiljs/client` `Auth` helper ships with the **dev** key pinned, so a deployment
MUST pass its own:

```ts
import { Auth } from 'toiljs/client';

// Set by `toiljs generate auth` in the project .env, embedded during the client build.
const hex = import.meta.env.VITE_AUTH_KEM_PUBLIC_KEY;
if (!hex || !/^[0-9a-f]{2368}$/.test(hex)) throw new Error('Missing auth public key');
const SERVER_KEM_PUBLIC_KEY = Uint8Array.from(hex.match(/../g)!, byte => parseInt(byte, 16));

await Auth.login(username, password, { serverKemPublicKey: SERVER_KEM_PUBLIC_KEY });
await Auth.register(username, password, { serverKemPublicKey: SERVER_KEM_PUBLIC_KEY });
```

Ship the public key with your client bundle (it's public, safe to embed). If it doesn't match the server's
`AUTH_KEM_SK`, login's `serverConfirm` check fails and the client aborts.

## Optional: audience & domain

Both are optional and have sensible defaults; set them for stability across host aliases:

| Key | Meaning | Default |
| --- | --- | --- |
| `TOIL_AUTH_AUDIENCE` | The service audience bound into the signed login message. | `"toil"` |
| `TOIL_AUTH_DOMAIN` | The `domain` field in the [stable `ToilUserId` derivation](./how-it-works.md#the-stable-user-identity-toiluserid): SHA-256 over the length-prefixed `toil.userid.v1` label, ML-DSA public key, username, and domain. | the request `Host` header, else `localhost` |

Set `TOIL_AUTH_DOMAIN` explicitly if your site answers on multiple hostnames, otherwise the same user could
get different `ToilUserId`s from different aliases. Once users exist, changing it changes everyone's id, so
pick it before launch.

## Email confirmation

Two plain env vars (tenant-readable, like `PUBLIC_BASE_URL`) control the built-in email-verification flow. They are separate on purpose: sending a verify email at registration is one decision, blocking login until confirmed is another.

| Key | What it does |
| --- | --- |
| `AUTH_EMAIL_CONFIRMATION` | Registration emails a one-time confirm link (`/confirm#token=…`) and stores the account **unconfirmed**. Login is **not** blocked: the user can sign in, and you nudge them to verify. Use this for "verify at signup, but let people in". |
| `AUTH_REQUIRE_EMAIL_CONFIRMATION` | The stricter form: does everything above AND **refuses login** until the email is confirmed (a distinguishable status the client surfaces as `EmailNotConfirmedError`, so the UI can prompt "confirm your email / resend"). Implies `AUTH_EMAIL_CONFIRMATION`. On the managed edge this is force-set from the per-domain Dacely setting. |

When confirmation is required, registering with an address that already has an account answers like any other registration, so nobody can test which addresses are registered. The address's owner gets an email about it instead. Tell people after sign-up to check their inbox, and that an address with an account gets a note about that.

An account that is not confirmed within 24 hours stops reserving its username and email: the next registration that asks for either one replaces it. A Google sign-in whose address Google vouches for takes the email over at once. Confirmed accounts, and accounts registered while confirmation was not required, are never replaced.

With neither set, accounts are auto-confirmed at registration and no confirm email is sent. The one-time link is delivered by email; in `toiljs dev` it is drawn in the console (no mailer needed). Both use the standard non-enumerating responses (a generic 200 that never reveals whether an address exists).

## Argon2id strength (known limitation)

The built-in controller currently uses **demo-light** Argon2id params (32 MiB, 2 iterations, 1 lane) so it
stays responsive in a browser tab. These are baked into the shipped controller today; **config-driven
tuning is a planned follow-up.** For a high-value production deployment you should either wait for the
config knob or hand-write your own controller with `≥ 256 MiB / ≥ 3 iterations`. The OPRF still provides the
primary offline-attack resistance regardless, but raise these before protecting anything sensitive.

The client always derives against whatever params the server returns in `/login/start`, so when the config
knob lands you can raise them server-side with **no client change**.

## Deploy checklist

- [ ] `AUTH_SESSION_SECRET` set (32 random bytes), identical on every edge instance.
- [ ] `AUTH_OPRF_SEED` set (32 random bytes).
- [ ] `AUTH_KEM_SK` set (an ML-KEM-768 secret key), and its **public** half pinned in the client via
      `serverKemPublicKey`.
- [ ] `TOIL_AUTH_DOMAIN` set if you serve multiple hostnames (stable `ToilUserId`).
- [ ] (Recommended) Argon2id params reviewed for your threat model.

`toiljs start` refuses to start when the built server uses auth and one of these secrets is missing, is a
published development value, or (for `AUTH_KEM_SK`) is not a valid key. This also applies when your code
overrides a secret with a `set*()` call. Rerun `toiljs generate auth` to fill in what is missing without
changing existing keys. The CLI doctor warns about missing secrets earlier, run it before you ship.

## Restrict built-in auth routes

Applications can refuse optional auth routes in `toil.config.ts`:

```ts
export default defineConfig({
    server: {
        auth: true,
        authRoutes: {
            google: false,
            twoFactorSetup: false,
            deleteAccount: false,
        },
    },
});
```

All switches default to `true`, preserving the existing API. `google: false`
returns 404 from `POST /auth/google/start` and `/auth/google/login`, even when
the Google client ID and session secret are configured. `twoFactorSetup: false`
refuses enrollment and replacement through authenticated `POST /auth/2fa/setup`
and `/auth/2fa/setup/verify` for **both email (method 1) and authenticator (method 2)**.
Removing an existing factor (method 0) stays available and requires proof of the
current factor. Pending enrollments cannot be confirmed after setup is disabled.
`deleteAccount: false` returns 404 from authenticated `POST /auth/delete`, so an
application can require its own data-cleanup workflow before calling
`AuthService.deleteUser`. Authentication and rate limits still apply to protected routes.

Existing factors remain required at sign-in: `/auth/2fa/verify` and
`/auth/2fa/status` stay available. Password registration/login, email confirmation,
reset and sessions keep their existing behavior. An action returning
401 after its session guard succeeds does not clear either browser cookie;
the next authenticated request can still use the session.

These settings also apply to `import 'toiljs/server/auth'`. They are compiled into
the application Wasm for development, Node production workers, and the native
edge. Rebuild and deploy the server artifact after changing them; restart
`toiljs dev` after editing config. Environment settings cannot override a disabled
route. Enabling a route later requires an explicit config change and rebuild.

Framework contributors can run the route-policy proofs **from a toiljs repository
checkout** with `npx vitest run test/proof`. These test files are not shipped in
application projects. In that checkout, run `npm run build`, then
`TOILJS_BROWSER_TESTS=1 npx vitest run test/proof` for Chrome cookie checks through
`toiljs dev` and `toiljs start`. Set `CHROME_BIN` if needed.

## Upgrading to 0.0.118

Login now requires `AuthOptions.serverKemPublicKey`, the 1184-byte public key matching
`AUTH_KEM_SK`. There is no implicit fallback to the published development key. Keep
existing OPRF and KEM secrets when upgrading; replacing the OPRF seed invalidates
existing password credentials. Project-root `VITE_*` variables are loaded by default.

Sessions use a versioned signed payload with a random session identifier and a user
revocation generation. Pre-upgrade session cookies and pending login challenges are
rejected, so users must sign in again. Single-session logout revokes the signed session;
`POST /auth/logout-all`, password reset, and confirmed two-factor changes revoke all
sessions. Password reset and two-factor changes also advance the account's
`credentialRevision`; `logout-all` does not. Use it to end credentials your app issues, such
as API keys: see [extending auth](./extending.md#long-lived-credentials).
Two-factor changes require a fresh login after success. Existing account IDs
remain stable after password reset. The compiler includes the new revocation and factor
settings database declarations automatically.

Authenticated factor operations accept `headers` and `onRequestFailed(status)` options
for application account guards. HTTP failures include their status in the client error.

## Session lifetime

Successful password and two-factor sign-ins issue sessions valid for seven days
(604800 seconds). The signed expiry and both session/display cookie lifetimes
match. This is a fixed lifetime from sign-in, not an idle timeout. Logout, password
reset, and account revocation can end a session earlier. Existing cookies retain
the expiry they were issued with; sign in again to receive the longer lifetime.

## Account deletion

`await Auth.deleteAccount(options)` calls authenticated `POST /auth/delete`.
It releases the sign-in account's username and email, revokes all its sessions,
and clears both browser cookies. Clean application-owned records and projections
before calling it. The endpoint operates only on the authenticated user's account.

Deletion marks the old account before cleanup and frees the username last.
If cleanup is interrupted, retry with the existing session. Registration also
finishes an interrupted deletion before claiming the username. Conditional
writes prevent an overlapping request from removing or modifying a replacement
account. Confirm/reset links and pending logins bind to an account incarnation;
links issued before this upgrade are rejected and can be requested again.
Deletion erases the historical factor names and sealed secrets in session epochs,
legacy factor heads/revisions, and enrollment replay counters. Large histories
are processed in bounded slices; retry an incomplete deletion. During cleanup,
the original deletion session can only resume `POST /auth/delete`; it cannot
access other authenticated endpoints. A re-registered account starts with fresh
factor settings. Anonymous numeric epoch fences and opaque incarnation guards
remain to reject copied cookies and delayed replays of old account rows; random login challenges expire and cannot
be redeemed against a replacement account.

For cleanup that spans background runs, finish deleting application-owned data,
then call `AuthService.deleteUser(id)` from a `@job`, passing a `ToilUserId`.
It uses the same account cleanup and session revocation as `/auth/delete`,
without a signed-in request. Request Actions, Queries, and Derives are rejected.
It returns `true` after removing the account, or `false` if the ID is absent,
its index is stale, or its account incarnation no longer owns that ID. Concurrent
updates and storage failures throw; retry them to resume deletion. A marked account
cannot sign in while cleanup is incomplete. Permanent incarnation guards and
session epochs remain after deletion. The ID index removes the deleted account's
username/realm pointer after the account is removed, using a conditional update
that preserves pointers for replacement accounts.

Registration stores the ID index before activating the account; sign-in repairs
missing entries. Existing deployments should backfill their accounts from a Job
before relying on ID deletion. `AuthService.indexUsers(limit = 8, cursor = null)`
indexes at most eight accounts per invocation and returns the next cursor, or
`null` at completion. Persist the cursor after a successful invocation and keep
calling even when a page indexes no accounts. Retry the same cursor on failure.
The scan requires a [complete local collection copy](../database/documents.md#background-collection-scans)
and, for existing native data, the record-directory migration described there.
Accounts predating stored stable IDs require the original `TOIL_AUTH_DOMAIN`
value; the Job refuses to guess a historic request hostname or port. Accounts
with stored IDs do not require that setting.

Normally an ID identifies one realm. If a deployment intentionally assigns the
same ID to accounts in multiple realms, pass the normalized realm as the second
argument: `AuthService.deleteUser(id, 'example.com')`. Ambiguous lookups throw.
The index supports up to sixteen realms per ID. Account pointers include an
incarnation so a delayed cleanup cannot remove a replacement with another ID.
Re-registering with identical credentials and identity-domain inputs can reuse
the same stable ID; applications requiring a distinction between those lifetimes
should retain their own deletion generation.
