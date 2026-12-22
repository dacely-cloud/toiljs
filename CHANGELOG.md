# Changelog

## [v0.0.144] - 2026-12-22

Changes to check when upgrading:

- `X-Forwarded-For` is ignored unless its sender is listed in `server.trustedProxies` or `TOILJS_TRUSTED_PROXIES`. Behind a reverse proxy or tunnel, list it, or every visitor shares one address and one rate limit.
- `toiljs start` refuses to start when an app that uses auth has missing, malformed or published `AUTH_SESSION_SECRET`, `AUTH_OPRF_SEED` or `AUTH_KEM_SK`, and warns when `PUBLIC_BASE_URL` is missing. Run `toiljs generate auth` to create the secrets.
- The live-update channel no longer passes messages from one visitor to all others. Set `server.channelRelay` to keep that. Server broadcasts are unchanged.
- With required email confirmation, sign-up with an address that already has an account answers like any other sign-up, and the owner gets a notice at most once a day (`emails/auth-exists.tsx` customizes it). Unconfirmed sign-ups expire after 24 hours.
- TypeScript 7.1.2 and ToilScript 0.1.69 are required. ToilScript 0.1.69 traps when a store operation fails instead of returning a default.
- Sign-ins that are between two steps during the upgrade fail once and must be repeated.

Security:

- Resolve bracket routes in linear time; a crafted path could occupy the server.
- Keep the content of emails out of a production server's log and memory.
- Answer 500 instead of writing a response header that contains a line break.
- Refuse more than 32 KiB on the built-in auth routes before reading it, and answer 503 when the request bodies held in memory reach their limit. The 8 MiB limit of other routes is unchanged.
- Limit email-code guesses per account, as for authenticator codes, without affecting existing sessions or password reset.
- Bound the memory of the rate limiter and the pending sign-ins stored per account.
- Give the dev toolbar source files only, and only to this machine; refuse Vite's socket to pages of other sites.
- Cache a response marked `auth=1` only for the credentials it was made for, and key cached bodies on SHA-256.
- Keep exception text out of error replies, and make the database file readable by its owner only.
- Resolve parse5 to 8.1.1 or later.

Other:

- Save the database only when a request changed it. Reads no longer rewrite the file. A database file that cannot be read stops the start instead of being replaced.
- Add `credentialRevision` for long-lived credentials that must end with a password reset, factor change or account deletion, and `AuthService.sessionGeneration()`.
- Pass request bodies between the HTTP workers and the main process as bytes instead of base64.

## [v0.0.143] - 2026-12-16

- Upgrade Vite to 8.4.4, oxc-parser to 0.163, Oxlint to 1.98 with its TypeScript checker, Babel to 8.1, jsdom to 31.3, Sharp, Nodemailer, Juice, DOMPurify, Noble Curves, the Stylistic ESLint plugin and the React Vite plugin. Refresh the root and example lockfiles.
- Move cross-spawn to 7.1.2 and minimatch to 11.0.13 to close a critical Windows command injection advisory and a low cache-key advisory in the toolchain.
- Update the starter templates to the current React types, Oxlint, its TypeScript checker, Prettier and Sass 1.109. Sass stays on 1.x because Vite 8.4.4 only accepts Sass 1.
- Read and discard the signing algorithm field in the dev server's `signOp` the same way `verifyOp` does.

## [v0.0.142] - 2026-11-22

- Upgrade Babel, Juice, Nodemailer, Oxlint's TypeScript checker, and the Vitest test stack. Refresh the root and example lockfiles.
- Handle the npm argument separator in the CLI and keep help available offline.
- Require static imports at the top of TypeScript files.

## [v0.0.141] - 2026-11-17

- Run L4 in a dedicated worker thread alongside L1 with `server.daemon.enabled`, sharing the server database while keeping daemon startup, scheduled jobs, reloads, and background materializers off the request event loop.
- Support `console.log`, `info`, `debug`, `warn`, and `error` across compiled server tiers, including ordinary classes with `toJSON()` or `toString()`, JSON values, arrays, and safe terminal colors. No base class or decorator is required for custom serializers.
- Escape terminal commands, control characters, bidirectional markers, and forged line breaks at the logging host boundary; validate color sequences and close colors before later records. Preserve message and invocation limits. Native deployments should include the matching toil-backend console hardening.
- Upgrade runtime, development, peer, example, and generated starter dependencies to current stable versions, refresh lockfiles, and require ToilScript 0.1.68 with stable Binaryen 132 and the current AssemblyScript changes.
- Use patched glob matching in repository browser tooling and exclude generated editor declarations from starter packages and version control.

## [v0.0.140] - 2026-11-08

- Remove the 500-file and directory-depth limits from server source discovery so all server surfaces are compiled.
- Upgrade runtime and development dependencies to the latest stable releases, refresh root and example lockfiles, and update starter testing, linting, Sass, and Tailwind versions.

## [v0.0.139] - 2026-10-28

- Build the client in isolated staging through integrity generation, prerendering and SSR extraction. Publish assets before HTML, then prune obsolete output. Compilation failures and cancellation preserve the previous client output instead of exposing missing or partially written chunks.

## [v0.0.138] - 2026-10-28

- Erase historical two-factor settings and replay counters during account deletion, with bounded retryable cleanup, raw-byte release of old schemas, and generation fences that preserve session revocation across account recreation.
- Add `server.authRoutes.deleteAccount`; disabling factor setup still allows proof-backed removal of an existing factor.
- Build cold artifacts with the minimal collector and collect between resident calls on updated Node/native hosts, preserving daemon state without incremental barriers.
- Add exact `RateLimit.TrailingWindow` on Node and native hosts. Require ToilScript 0.1.67; deploy toil-backend 0.1.1 before using the new strategy or minimal cold runtime.
- Sort build-cache library listings and expose per-tier miss reasons with `TOILJS_BUILD_CACHE_DEBUG=1`.
- Correct auth/config and derive permission documentation; document native gas prices, measurement, routing, byte/write accounting, continuation polling and fresh Scylla keyspace readiness.

Validation: 808 framework tests pass with normal and strict database limits, alongside browser auth checks, both example builds/typechecks/lints, and a clean starter installation from a cached older CLI. See [the release audit](docs/release-audit-2026-10-28.md) for all sixteen report items, additional regression fixes, and verification limits.

## [v0.0.137] - 2026-10-27

- Compile request, stream, and daemon tiers in bounded parallel processes, dividing Binaryen's CPU budget among active jobs while preserving configured optimization levels and assertions.
- Reuse unchanged server tiers after checking actual dependency contents, failed import lookups, library listings, compiler implementation, options, and output hashes. Keep dependency manifests in `.toil/compiler` without duplicating compiled artifacts.
- Stage and validate tier outputs before publishing, isolate WAT, maps, bindings, and editor declarations, drain workers after failures or cancellation, and serialize complete builds of the same project across processes.
- Skip SSR/SSG module evaluation for routes with no matching exports and skip generic email rendering when every template is an auth override. Preserve re-exported and dynamic rendering opt-ins.
- Add `TOILJS_BUILD_CACHE=0` for forced recompilation and `TOILJS_BUILD_JOBS` to limit concurrent compiler jobs. Custom transforms and extended compiler configs keep serial, uncached CLI behavior.
- On `/root/nerva-ui`, full recompilation improved from 28.6 seconds to 13.7 seconds and builds with unchanged server inputs took 2.6 seconds. All three Wasm artifacts were identical across full, cached, and forced-recompile runs. Validation includes 796 passing tests, framework build, typecheck, and lint.

## [v0.0.136] - 2026-10-27

- Enable application server logging by default in development and keep production logs disabled unless `server.logging: true` is configured. Compile the policy into request, stream, and daemon Wasm artifacts, including edge deployments; rebuild after changing it.
- Support scalars, arrays, typed arrays, generated `@data` JSON, and errors through the ambient `Log` API, with `log` and `debug` convenience methods and matching editor declarations.
- Reset the log allowance for every stream event so resident connections continue logging after their first 32 messages. Preserve the per-call host limits.
- Extend the Node/SSR `Logger` with every log level, multiple values, object and error inspection, console formatting, and explicit production opt-in.
- Add configurable built-in auth route restrictions and cookie regression coverage from the previously unreleased changes on `main`.

## [v0.0.135] - 2026-10-22

- Re-release the Google sign-in, authenticator security, and dependency updates from v0.0.134 with unchanged runtime behavior and ToilScript 0.1.66 compatibility.

## [v0.0.134] - 2026-10-22

- Include Google sign-in, Google Authenticator, and hardened session management. Deploy the matching updated toil-backend first; session format 3 requires users to sign in again.
- Upgrade all available runtime and development dependencies to current stable versions, refresh root and example lockfiles, and align generated app defaults and optional Sass tooling.
- Publish version tags using npm trusted publishing through GitHub OIDC, with the current npm toolchain and no token-based registry configuration.

## [v0.0.133] - 2026-10-22

- Add Google Identity Services login and an official React sign-in button, with browser-bound nonces, offline token verification, bounded replay state, and existing sessions and two-factor controls.
- Add Google Authenticator-compatible TOTP enrollment, encrypted binary secrets, account-wide attempt limits, single-use codes, and safe factor changes. Optimize auth database calls and native codecs without weakening revocation races.
- Require owner-authoritative backend unique lookups so replication lag cannot hide revocation or factor claims.
- Harden factor changes with an atomic policy/revocation commit, conditional challenge updates, account-wide replacement limits, independent third-party email confirmation, and optional JWT not-before validation. Session format 3 requires users to sign in again and isolates security state by Host.
- Add `client.coop` for Google popup compatibility. Deploy the updated toil-backend first; see `docs/auth/google-and-authenticator.md` for configuration and runtime requirements.

## [v0.0.132] - 2026-10-19

- Declare the compiler-provided `AuthUser` type and `__toildbResolve` collection resolver in the shipped server globals so editors recognize them without application shims or generated lint output. Preserve custom `@user` fields through the generated principal declarations.

## [v0.0.131] - 2026-10-19

- Preserve the browser Host header through the development Vite proxy so application origin-specific response policies, including localhost popup handoffs, receive the public origin instead of the internal loopback address. Retain multiple Set-Cookie headers, manual redirects, binary bodies, and HEAD handling.

## [v0.0.130] - 2026-10-19

- Format browser security deployment instructions with colored headings and actions, aligned hosting guidance, and spaced rule blocks. Preserve complete copyable expressions and header values, generic project rules, and plain output when terminal colors are disabled.

## [v0.0.129] - 2026-10-19

- Print generic Cloudflare deployment instructions after successful client builds, using the final generated header rules, configured hostname, complete policy values, and project-defined route exceptions.
- Support explicit `script-src` and `script-src-elem` overrides and an empty `require-trusted-types-for` array for script-injecting integrations such as Cloudflare analytics and challenges. Strict hash/nonce and Trusted Types defaults remain enabled unless explicitly overridden; document the reduced injection protection of compatibility settings.
- Correct RegExp compile-error guidance, the framed and domain-separated user-id derivation, and startup Job permissions throughout the docs and API comments.
- Ship the native auth vectors as a package JSON export and beside the generated protocol guide so its fixture link resolves.

## [v0.0.128] - 2026-10-18

- Add query-readable `SortedIndex` cursor pages and sortable `SortKey` encodings, so request handlers can read ordered lists without assembling their own paged Views.
- Add `Db.atomic` and partitioned Documents for all-or-nothing conditional batches across up to 16 records, with durable idempotency tokens. These require one explicit partition, one database, localOnly Documents without `@unique`, and shared persistent ToilDB; ordinary or cross-partition records are outside this API.
- Add `Db.changes` with bounded changed-key candidates and conservative full-rescan fallback. View publications do not retrigger their own derive.
- Persist named derive checkpoints by database and method, so reordering declarations does not redirect cursors. Add durable `Db.continueDerive` requests and idle background retries, plus `Db.runDerive` for scheduled time-dependent folds.
- Add bounded Job/Derive `Documents.scan` pages with typed snapshots and scoped cursors. Scans require a complete local copy; existing native keyspaces need scan-directory backfill after all writers upgrade.
- Expose `Db.budget` counters and remaining limits, with dev diagnostics and matching native accounting. Document catalog ceilings and native result-byte accounting, including missing-entry framing.
- Preserve completed dev database writes when a later guest operation traps, including persistence to disk. Document that traps and timeouts do not roll back earlier ordinary writes.
- Add `@job onStart`, background `AuthService.deleteUser(id, realm)`, bounded legacy account-index backfill, session revocation, incarnation fencing, and deletion-index cleanup. Add the preactivation, retryable `AuthService.onRegistered` hook.
- Add typed `Blobs<K>` with exact-size signed uploads, streamed client transfers, range reads, method-bound URLs, and a persistent loopback disk adapter for dev. Production storage uses configured S3 Signature V4 operations; document bucket CORS and application CSP origins.
- Add bounded `Images.stripExif`, `Images.resize`, and `Images.thumbnail` for JPEG, PNG, and still WebP. The shared Rust codec runs in disposable native/WASI workers, applies orientation, strips personal metadata, and preserves ICC profiles and alpha within documented limits.
- Add `Response.data(value, status)` and default percent/UTF-8/plus query decoding. The companion native HTTP fix preserves all valid status codes rather than silently returning 200 for unlisted codes.
- Ship static server/runtime/global declarations for fresh projects and the standard auth principal. Generate editor codec declarations during build and dev, including typed `encode`, `decode`, and `encodedSize`, so WebStorm with TypeScript 7 can see compiler-generated methods.
- Add a supported daemon `httpMock`, public `runTask(name, atMillis)` results, an injected dev clock, and deterministic request interleaving hooks for real Wasm race tests.
- Document the native auth protocol with independently checked JavaScript, guest-Wasm, and Rust vectors. Document the supported shared TypeScript/ToilScript subset.
- Add default CSP/COOP headers, Trusted Types integration, integrity-pinned scripts, and configurable resource origins across browser, SSR, dev, and production responses.
- Require toilscript 0.1.66, which also adds strict nontrapping u256 parsing, checked integer arithmetic, Unicode normalization/properties, generated encoded sizes, and compile-time rejection of unsupported RegExp.
- Document a loopback native staging host that exercises gas, DB deadlines, uniqueness, JSON statuses, and query decoding against live ToilDB. Native capability reports identify the binary hash, supported daemon catalogs, and host imports; deployed fleet compatibility still requires operator inventory.

New native imports and daemon startup metadata require the matching toil-backend build. The npm packages do not deploy that backend. Native blob/image, atomic-batch, scan/backfill, and account-maintenance deployment requirements are documented with each API.

## [v0.0.127] - 2026-10-18

- Show the route's loading view while a nested layout loader is pending, then render the layout and page when their data is ready.
- Ship the explicit `.js` SSR marker import so the built client loads in Node ESM without application postinstall patches.
- Cover pending layout data and direct Node ESM client imports with framework regression tests.

## [v0.0.126] - 2026-10-13

- Run daemon methods tagged `@scheduled` and `@job` with Job database permissions and budgets in dev and on an updated edge host. Startup and untagged ticks retain Action permissions.
- Require toilscript 0.1.65 and daemon catalog v2 for scheduled Job metadata; retain v1 for Action-only daemons and reject unsupported or malformed catalogs.

## [v0.0.125] - 2026-10-13

- No changes


## [v0.0.124] - 2026-10-10

- Add a dedicated Testing group to `toiljs doctor`, checking actual installed runner, browser, driver, and coverage versions, compatible ranges, matching Vitest/coverage releases, configuration, and scripts. Unconfigured legacy apps get warnings; broken configured tooling fails.
- Add testing repairs to `doctor --fix` and accepted `toiljs update` runs, including setup when `update --yes` has no package upgrades. Preserve custom configs, existing files, nonempty scripts, and explicit package sources.
- Include tests in plain JSON TypeScript configs, ignore test reports, recognize Bun text lockfiles in doctor, and keep native test updates on supported majors with matching Vitest/coverage releases.
- Extend packaged-install validation to verify the Testing report and read-only doctor behavior.

Validation: all 587 framework tests passed, along with build, typecheck, lint, and packaged checks for doctor diagnostics, automatic unit/browser testing, V8 reports, repeated runs, and failure exit status.

## [v0.0.123] - 2026-10-10

- Add native Vitest unit tests, real Chrome component tests through WebdriverIO, and V8 coverage to every project template, including runnable examples and test scripts.
- Add `toiljs test` with automatic installation of missing testing dependencies, project selection, watch mode, argument forwarding, and CI failure exit codes. Preserve existing configurations and files.
- Export the `toiljs/vitest` preset and `toiljs/vitest/setup` globals, and document testing, browser configuration, coverage reports, and existing-project setup.
- Upgrade all framework and example dependencies and scaffolded tool versions to their latest stable releases.

Validation: framework and example builds, typechecking, lint, framework tests, API documentation generation, and packaged-project checks passed, including automatic test installation, all three templates, Chrome interaction, V8 reports, repeated runs without reinstalling, and failing-test exit status.

## [v0.0.122] - 2026-10-06

- Fix `npx toiljs create` failing with a peer-dependency ERESOLVE when upgrading an existing CLI cache from TypeScript 6 to TypeScript 7. Generated projects still install TypeScript 7, and `toiljs doctor` still checks compiler support.
- Include the app starter's SSR renderer and stream files, enable its required auth configuration, and preserve its catch-all docs route in the npm package.
- Add a packaged-install CI check covering cached CLI upgrades, Sass/Tailwind scaffolding, installation, build, typecheck, and lint.

Validation: all 563 tests passed, along with framework and example builds, type checks, lint, API documentation generation, and packaged project checks with npm 11 and npm 12.


## [v0.0.121] - 2026-10-04

- Require ToilScript 0.1.63 and update the project scaffolder, dependency diagnostics, examples, and lockfiles to the new compiler.
- Raise development database values and getMany key frames to 2 MiB, with clearer size errors and documentation matching production limits.
- Support explicit conditional document writes and Events.get / Events.last in the development database host.
- Display localhost in local server URLs.
- Add `toiljs generate auth`, consolidate authentication state, and fail closed when authentication reads are unavailable.
- Prevent failed route loaders from retrying on every render and fix the client runtime import for Node ESM.
- Use monotonic timing for daemon execution and document route deadlines and time semantics.

Validation: all 563 tests passed, along with framework and example builds, type checks, lint, API documentation generation, and installed-package smoke checks.


## [v0.0.120] - 2026-09-29

- No changes


## [v0.0.119] - 2026-09-28

- No changes


## [v0.0.118] - 2026-09-28

- No changes


## [v0.0.117] - 2026-09-14

### Other Changes

- feat!: upgrade to TypeScript 7 and Oxlint ([#213](https://github.com/dacely-cloud/toiljs/pull/213)) by @BlobMaster41




## [v0.0.116] - 2026-07-29

- No changes


## [v0.0.115] - 2026-07-11

- No changes


## [v0.0.115] - 2026-07-11

- Add the `agent` create template: a minimal scaffold with basic client routing and one
  correctly-structured `@rest` endpoint the home page calls (`toiljs create <name> --template agent`).
- Fix a Tailwind install failure: pin `tailwindcss` / `@tailwindcss/vite` to `^4.3.0` so they resolve
  against the Vite 8 toiljs ships (older 4.x cap their Vite peer at `^7` and ERESOLVE on install).


## [v0.0.114] - 2026-07-10

- No changes


## [v0.0.113] - 2026-07-09

- No changes


## [v0.0.112] - 2026-07-08

- No changes


## [v0.0.111] - 2026-07-07

- No changes


## [v0.0.110] - 2026-07-06

- No changes


## [v0.0.108] - 2026-07-06

- No changes


## [v0.0.107] - 2026-07-05

- No changes


## [v0.0.106] - 2026-07-05

- No changes


## [v0.0.105] - 2026-07-05

- No changes


## [v0.0.104] - 2026-07-05

- No changes


## [v0.0.103] - 2026-07-05

- No changes


## [v0.0.102] - 2026-07-05

- No changes


## [v0.0.101] - 2026-07-05

- No changes


## [v0.0.100] - 2026-07-05

- No changes


## [v0.0.99] - 2026-07-05

- No changes


## [v0.0.98] - 2026-07-05

- No changes


## [v0.0.97] - 2026-07-05

- No changes


## [v0.0.96] - 2026-07-05

- No changes


## [v0.0.95] - 2026-07-05

- No changes


## [v0.0.94] - 2026-07-05

- No changes


## [v0.0.93] - 2026-07-05

- No changes


## [v0.0.92] - 2026-07-05

- No changes


## [v0.0.91] - 2026-07-05

- No changes


## [v0.0.89] - 2026-07-04

- No changes


## [v0.0.87] - 2026-07-03

- No changes


## [v0.0.85] - 2026-07-03

- No changes


## [v0.0.84] - 2026-07-02

- No changes


## [v0.0.83] - 2026-07-01

- No changes


## [v0.0.82] - 2026-07-01

- No changes


## [v0.0.81] - 2026-06-29

- No changes


## [v0.0.81] - 2026-06-29

- `Image` `placeholder="blur"` now works without manual setup. Importing with the `?toil` flag (`import hero from './hero.webp?toil'`) runs a build-time `sharp` step that generates a tiny resized + blurred base64 LQIP plus the intrinsic dimensions, and `Image` consumes that object to auto-fill the blur placeholder and aspect-ratio (the Next.js static-import model).
- A plain string `src` with no `blurDataURL` now falls back to a neutral skeleton shimmer instead of rendering nothing.
- `width`+`height` (or the `?toil` dimensions) emit an explicit `aspect-ratio`, so the image reserves space and can't shift layout on load — for both the plain and `fill` paths. Rebuild to pick up the updated shell CSS.

## [v0.0.80] - 2026-06-29

- No changes


## [v0.0.80] - 2026-06-29

- Fix `Image` `fill`: it no longer absolutely-positions the image, which (without a positioned, sized ancestor) made it either fill the whole page or collapse to a zero-height box and vanish. `fill` now lays out in-block — it fills its box's width at natural height, or covers the box when sized via `width`/`height`/`aspectRatio` — so it can't escape or disappear. Rebuild to pick up the updated shell CSS.

## [v0.0.79] - 2026-06-29

- No changes


## [v0.0.79] - 2026-06-29

- Add `SlotValues.setTitle(s)`: a guest `render` can set a per-request SSR `<title>` (e.g. a data-driven blog or profile title). The host splices it into the document title and strips the internal carrier header so it never reaches the client. Build-time titles (static metadata / the component head) are unchanged; `setTitle` only overrides when the guest opts in.

## [v0.0.78] - 2026-06-29

- No changes


## [v0.0.78] - 2026-06-29

- Render component-level head server-side: `useHead`/`useTitle`/`<Head>` set in a layout or page (not just a route's static `metadata`) now appear in the SSR HTML, deduped against the route's SEO and owned by the client head manager on hydration.

## [v0.0.77] - 2026-06-29

- No changes


## [v0.0.77] - 2026-06-29

- Remove `titleTemplate` from the head/metadata API. It only applied client-side (never in the SSR HTML) and confusingly diverged the server vs client `<title>`. Set a route's full title directly; a layout's `<Head title>` is still the fallback for routes that set none.
- SSR routes referencing an imported image asset (which resolves to a dev-only URL) now fall back to client rendering with a clear warning instead of baking a URL that 404s in production. Reference images on SSR routes via a public/ string path (`src="/images/x.webp"`) for full SSR.
- `Image` `fill` now wraps the image in its own positioned, block-level box (sized via `width`/`height` or `style`), so it can only ever fill that box — never the whole page; `className`/`style` apply to the box.

## [v0.0.76] - 2026-06-29

- SSR routes now render their per-page SEO in the served `<head>`: each `ssr=true` route bakes its resolved metadata (title, description, canonical, og:* incl `og:image`, twitter, jsonLd) into the template head, at parity with the static prerendered page. Previously every SSR route served the generic shell `<head>`, so per-route titles/descriptions and social-preview images were missing server-side.
- `Image`'s `fill` and blur placeholder now lay out via overridable CSS classes (`toil-img-fill` / `toil-img-blur`, shipped in the shell `<head>`) instead of forced-inline styles, so they are SSR-safe and the app's own CSS can override them.

## [v0.0.75] - 2026-06-29

- No changes


## [v0.0.75] - 2026-06-29

- Fix the dev-server module validator to accept the `analytics_read` + `analytics_list_sites` host imports, so an app using toilscript's `Analytics` API loads under `toiljs dev` SSR (0.0.74 shipped the runtime stubs but the validator still rejected the imports).
- Stream the `@connect`-staged egress as the connection's initial frames.

## [v0.0.74] - 2026-06-28

### Other Changes

- fix(client): make Link inert for a missing href instead of throwing ([#204](https://github.com/dacely-cloud/toiljs/pull/204)) by @BlobMaster41




## [v0.0.74] - 2026-06-28

- Add the dev-server analytics runtime: `env.analytics_read` + `env.analytics_list_sites` stubs, so toilscript 0.1.49's `Analytics` API works under `toiljs dev` (mirrors the edge ABI: bounds, UTF-8, cursor pagination).
- Fix the production server (`npm start`) to serve each route's prerendered `<route>/index.html` instead of the root shell, so per-page metadata shows in view-source.
- Keep the dev toolbar/overlay out of production builds.
- Make `Link` inert for a missing `href` instead of throwing (#204).

## [v0.0.73] - 2026-06-26

- No changes


## [v0.0.72] - 2026-06-26

- No changes


## [v0.0.71] - 2026-06-26

- No changes


## [v0.0.70] - 2026-06-26

- No changes


## [v0.0.69] - 2026-06-25

- No changes


## [v0.0.68] - 2026-06-25

- No changes


## [v0.0.67] - 2026-06-24

- No changes


## [v0.0.66] - 2026-06-24

- No changes


## [v0.0.65] - 2026-06-24

- No changes


## [v0.0.64] - 2026-06-24

- No changes


## [v0.0.63] - 2026-06-24

### Other Changes

- fix(ssr): emit Suspense markers so edge-SSR documents hydrate cleanly ([#202](https://github.com/dacely-cloud/toiljs/pull/202)) by @BlobMaster41
- fix(example): remove @stream Echo from examples/basic so it builds ([#203](https://github.com/dacely-cloud/toiljs/pull/203)) by @BlobMaster41




## [v0.0.62] - 2026-06-24

### Other Changes

- fix(ssr): client-render SSR documents instead of hydrating ([#200](https://github.com/dacely-cloud/toiljs/pull/200)) by @BlobMaster41
- feat(ssr): true hydration (renderToString + text-boundary markers) ([#201](https://github.com/dacely-cloud/toiljs/pull/201)) by @BlobMaster41




## [v0.0.61] - 2026-06-24

### Other Changes

- feat(toiljs): two-pass build + cold-artifact daemon dev runtime (M1 Phase 0) ([#196](https://github.com/dacely-cloud/toiljs/pull/196)) by @BlobMaster41
- feat(ssr): auto-generate the SSR slots module (no committed copy) + generate TOIL_DOCS from docs/*.md ([#197](https://github.com/dacely-cloud/toiljs/pull/197)) by @BlobMaster41
- SSR gap fixes + docs em-dash cleanup + CI ([#198](https://github.com/dacely-cloud/toiljs/pull/198)) by @BlobMaster41
- fix(devserver): only enforce DB route-kind gating when the guest declares it ([#199](https://github.com/dacely-cloud/toiljs/pull/199)) by @BlobMaster41




## [v0.0.60] - 2026-06-21

- No changes


## [v0.0.59] - 2026-06-20

### Other Changes

- fix(deps): 0 npm-audit vulnerabilities ([#194](https://github.com/dacely-cloud/toiljs/pull/194)) by @BlobMaster41
- chore(release): 0.0.59 ([#195](https://github.com/dacely-cloud/toiljs/pull/195)) by @BlobMaster41




## [v0.0.58] - 2026-06-20

### Other Changes

- chore(release): 0.0.58 ([#193](https://github.com/dacely-cloud/toiljs/pull/193)) by @BlobMaster41




## [v0.0.56] - 2026-06-18

### Other Changes

- feat(toildb): membership family dev emulator ([#181](https://github.com/dacely-cloud/toiljs/pull/181)) by @BlobMaster41
- feat(toildb): capacity family dev emulator ([#182](https://github.com/dacely-cloud/toiljs/pull/182)) by @BlobMaster41




## [v0.0.54] - 2026-06-17

- No changes


## [v0.0.53] - 2026-06-17

- No changes


## [v0.0.52] - 2026-06-17

### Other Changes

- feat(doctor): warn when a script wraps toiljs in npx ([#173](https://github.com/dacely-cloud/toiljs/pull/173)) by @BlobMaster41
- feat(auth): Toil PQ-Auth — post-quantum password login (OPRF keyed salt + ML-KEM mutual auth) ([#174](https://github.com/dacely-cloud/toiljs/pull/174)) by @BlobMaster41




## [v0.0.51] - 2026-06-16

### Other Changes

- fix(dev): restore cooked terminal input mode on shutdown ([#172](https://github.com/dacely-cloud/toiljs/pull/172)) by @BlobMaster41




## [v0.0.50] - 2026-06-16

### Other Changes

- chore(deps): toilscript ^0.1.27 + drop duplicate RateLimit decl ([#171](https://github.com/dacely-cloud/toiljs/pull/171)) by @BlobMaster41




## [v0.0.49] - 2026-06-16

### Other Changes

- fix(dev): harden Ctrl+C/watcher, recolor vite (ssr) log, graceful update, copy ([#170](https://github.com/dacely-cloud/toiljs/pull/170)) by @BlobMaster41




## [v0.0.48] - 2026-06-16

### Other Changes

- chore(deps): bump toilscript to ^0.1.26 (TS2395 @data editor fix) ([#169](https://github.com/dacely-cloud/toiljs/pull/169)) by @BlobMaster41




## [v0.0.47] - 2026-06-16

### Other Changes

- feat(email): brand Welcome email + preview; fix Ctrl+C orphan + log color ([#168](https://github.com/dacely-cloud/toiljs/pull/168)) by @BlobMaster41




## [v0.0.46] - 2026-06-16

### Other Changes

- ⬆️(deps-dev): Bump @microsoft/api-extractor from 7.58.8 to 7.58.9 in the dev-deps group ([#158](https://github.com/dacely-cloud/toiljs/pull/158)) by @dependabot[bot]
- fix(dx): cover emails/ in scaffold tsconfig + prettier-ignore generated files ([#166](https://github.com/dacely-cloud/toiljs/pull/166)) by @BlobMaster41
- feat(dev): email preview tool + client CSS reuse in emails ([#167](https://github.com/dacely-cloud/toiljs/pull/167)) by @BlobMaster41




## [v0.0.45] - 2026-06-16

### Other Changes

- feat(dev): fully implement email in dev mode (+ reusable Node mailer) ([#165](https://github.com/dacely-cloud/toiljs/pull/165)) by @BlobMaster41




## [v0.0.43] - 2026-06-15

### Other Changes

- fix(dx): type getUser/RateLimitService/TwoFactor in the editor; hydration-safe example (v0.0.43) ([#161](https://github.com/dacely-cloud/toiljs/pull/161)) by @BlobMaster41




## [v0.0.42] - 2026-06-15

### Other Changes

- chore(example): single-wasm demo (drop test-fixture tenants) ([#159](https://github.com/dacely-cloud/toiljs/pull/159)) by @BlobMaster41
- fix(dx): suppress AS235 + editor types (Time, decorators via toilscript 0.1.24) — v0.0.42 ([#160](https://github.com/dacely-cloud/toiljs/pull/160)) by @BlobMaster41




## [v0.0.41] - 2026-06-15

### Other Changes

- fix(dev): stop emails rebuild loop + editor types for server globals (v0.0.41) ([#157](https://github.com/dacely-cloud/toiljs/pull/157)) by @BlobMaster41




## [v0.0.40] - 2026-06-15

### Other Changes

- feat: email globals (EmailService/EmailTemplate/2FA) + React emails/ pipeline + client.ip ([#152](https://github.com/dacely-cloud/toiljs/pull/152)) by @BlobMaster41
- chore(emails): install juice@^12.1.0 for build-time CSS inlining ([#153](https://github.com/dacely-cloud/toiljs/pull/153)) by @BlobMaster41
- docs: Email and Rate limiting guides ([#154](https://github.com/dacely-cloud/toiljs/pull/154)) by @BlobMaster41
- chore: require toilscript ^0.1.23 (@ratelimit decorator) ([#155](https://github.com/dacely-cloud/toiljs/pull/155)) by @BlobMaster41
- chore: release v0.0.40 ([#156](https://github.com/dacely-cloud/toiljs/pull/156)) by @BlobMaster41




## [v0.0.39] - 2026-06-13

- No changes


## [v0.0.38] - 2026-06-13

### Other Changes

- fix(server-env): auto-generate the cookie-globals d.ts (fixes Cookie TS2345) ([#151](https://github.com/dacely-cloud/toiljs/pull/151)) by @BlobMaster41




## [v0.0.37] - 2026-06-13

### Other Changes

- fix(auth): PQ login over HTTP + full @auth session ([#150](https://github.com/dacely-cloud/toiljs/pull/150)) by @BlobMaster41




## [v0.0.36] - 2026-06-13

- No changes


## [v0.0.34] - 2026-06-13

### Other Changes

- feat(server): global cookie library (Cookie / Cookies / SecureCookies) covering RFC 6265bis attributes, prefixes, percent/base64url encoding, signing (HMAC-SHA256), and encryption (AES-256-GCM), with as-pect and end-to-end tests by @BlobMaster41
- fix: bignum @data fields cross JSON as decimal strings (exact past 2^53), toolchain on toilscript ^0.1.21 by @BlobMaster41
- test(rpc): regression test for the bignum JSON wire format by @BlobMaster41
- refactor(server): structured server layout (core/models/routes/services/scheduled) in the example and create templates by @BlobMaster41


## [v0.0.33] - 2026-06-12

### Other Changes

- feat(cli): frame the update warning in its own bordered box by @BlobMaster41
- feat(cli): randomized banner taglines by @BlobMaster41
- docs(readme): new positioning, table of contents, edge runtime capabilities and roadmap by @BlobMaster41


## [v0.0.32] - 2026-06-12

### Other Changes

- feat(cli): warn on every command when a newer toiljs is available ([#139](https://github.com/dacely-cloud/toiljs/pull/139)) by @BlobMaster41




## [v0.0.31] - 2026-06-12

### Other Changes

- v0.0.30: Web Crypto demo, oversized envelope handling, lazy uWS loading ([#136](https://github.com/dacely-cloud/toiljs/pull/136)) by @BlobMaster41
- ⬆️(deps-dev): Bump @microsoft/api-extractor from 7.58.7 to 7.58.8 in the dev-deps group ([#134](https://github.com/dacely-cloud/toiljs/pull/134)) by @dependabot[bot]
- ⬆️(deps): Bump sharp from 0.34.5 to 0.35.0 in the production-deps group ([#135](https://github.com/dacely-cloud/toiljs/pull/135)) by @dependabot[bot]
- deps: switch hyper-express to @dacely/hyper-express@6.17.4 ([#137](https://github.com/dacely-cloud/toiljs/pull/137)) by @BlobMaster41
- release 0.0.31: @dacely/hyper-express + @dacely/toilscript-loader, drop external direct deps ([#138](https://github.com/dacely-cloud/toiljs/pull/138)) by @BlobMaster41




## [v0.0.29] - 2026-06-08

### Other Changes

- fix(dev): buffer Vite proxy responses + yield page routes to the client ([#129](https://github.com/dacely-cloud/toiljs/pull/129)) by @BlobMaster41
- chore: bump toolchain to toilscript ^0.1.18 ([#130](https://github.com/dacely-cloud/toiljs/pull/130)) by @BlobMaster41
- chore: release v0.0.29 ([#131](https://github.com/dacely-cloud/toiljs/pull/131)) by @BlobMaster41




## [v0.0.28] - 2026-06-08

### Other Changes

- feat(dev): Web Crypto host functions in the dev server ([#127](https://github.com/dacely-cloud/toiljs/pull/127)) by @BlobMaster41
- harden(dev): bounds-safe params reader + short-GCM guard in the crypto mock ([#128](https://github.com/dacely-cloud/toiljs/pull/128)) by @BlobMaster41





## [v0.0.26] - 2026-06-08

### Other Changes

- fix(dev): color server build/rebuild logs + format server files ([#125](https://github.com/dacely-cloud/toiljs/pull/125)) by @BlobMaster41




## [v0.0.25] - 2026-06-07

### Other Changes

- fix(build)+feat(dev): visible server build + server-side hot reload ([#124](https://github.com/dacely-cloud/toiljs/pull/124)) by @BlobMaster41




## [v0.0.24] - 2026-06-07

### Other Changes

- feat(create): default install to Yes ([#123](https://github.com/dacely-cloud/toiljs/pull/123)) by @BlobMaster41




## [v0.0.23] - 2026-06-07

### Other Changes

- fix(create): scaffold a real server + compile all server files (fixes missing shared/) ([#122](https://github.com/dacely-cloud/toiljs/pull/122)) by @BlobMaster41




## [v0.0.22] - 2026-06-06

### Other Changes

- fix(example): server memory is per-request, not persistent ([#120](https://github.com/dacely-cloud/toiljs/pull/120)) by @BlobMaster41
- chore: target toilscript ^0.1.15 (lint-clean generated client); toiljs 0.0.22 ([#121](https://github.com/dacely-cloud/toiljs/pull/121)) by @BlobMaster41




## [v0.0.21] - 2026-06-06

### Other Changes

- chore: target toilscript ^0.1.14 (typed @data editor members); toiljs 0.0.21 ([#119](https://github.com/dacely-cloud/toiljs/pull/119)) by @BlobMaster41




## [v0.0.20] - 2026-06-06

### Other Changes

- fix(cli): toiljs build/dev build the server first; editor-clean example ([#117](https://github.com/dacely-cloud/toiljs/pull/117)) by @BlobMaster41
- feat(rest): return Response with headers + @data body; editor sees @data members + decorated classes ([#118](https://github.com/dacely-cloud/toiljs/pull/118)) by @BlobMaster41




## [v0.0.19] - 2026-06-06

### Other Changes

- feat(devtools): include the route's source code in AI prompts ([#108](https://github.com/dacely-cloud/toiljs/pull/108)) by @BlobMaster41
- fix(security): dev-endpoint hardening + full-codebase audit fixes ([#109](https://github.com/dacely-cloud/toiljs/pull/109)) by @BlobMaster41
- refactor(server): expose runtime as the toiljs/server/runtime library… ([#110](https://github.com/dacely-cloud/toiljs/pull/110)) by @BlobMaster41
- feat: server/runtime export + typed @data RPC client (Server, codec, doctor) ([#111](https://github.com/dacely-cloud/toiljs/pull/111)) by @BlobMaster41
- fix(io/cli): codec buffer-growth crash + i256, doctor --fix hardening ([#112](https://github.com/dacely-cloud/toiljs/pull/112)) by @BlobMaster41
- chore: toiljs 0.0.17 + RPC example demo + toolchain on toilscript 0.1.9 ([#113](https://github.com/dacely-cloud/toiljs/pull/113)) by @BlobMaster41
- fix(compiler): server-first build order + actionable error for missing shared/server ([#114](https://github.com/dacely-cloud/toiljs/pull/114)) by @BlobMaster41
- feat: prettier formats toilscript server (plugin) + doctor coverage; toilscript ^0.1.10 ([#115](https://github.com/dacely-cloud/toiljs/pull/115)) by @BlobMaster41
- feat(rest): @rest/@route HTTP layer + generated Server.REST fetch client ([#116](https://github.com/dacely-cloud/toiljs/pull/116)) by @BlobMaster41




## [v0.0.16] - 2026-06-03

### Other Changes

- feat: client/server config split, server rename, enforced client tooling ([#1](https://github.com/dacely-cloud/toiljs/pull/1)) by @BlobMaster41
- Epic branded CLI + interactive `toiljs create` ([#3](https://github.com/dacely-cloud/toiljs/pull/3)) by @BlobMaster41
- Client/server config split, src/server rename, enforced client tooling ([#2](https://github.com/dacely-cloud/toiljs/pull/2)) by @BlobMaster41
- feat: client WebSocket channel for the backend /_toil endpoint ([#7](https://github.com/dacely-cloud/toiljs/pull/7)) by @BlobMaster41
- feat: native BinaryWriter/BinaryReader + FastMap/FastSet (toiljs/io) ([#6](https://github.com/dacely-cloud/toiljs/pull/6)) by @BlobMaster41
- chore: remove all references ([#8](https://github.com/dacely-cloud/toiljs/pull/8)) by @BlobMaster41
- feat: harden the hyper-express backend server ([#9](https://github.com/dacely-cloud/toiljs/pull/9)) by @BlobMaster41
- feat: catch-all routes + custom 404 page ([#10](https://github.com/dacely-cloud/toiljs/pull/10)) by @BlobMaster41
- style: drop banner comments (TSDoc only) ([#11](https://github.com/dacely-cloud/toiljs/pull/11)) by @BlobMaster41
- feat: serve Vite dev through the hyper-express/uWS proxy ([#12](https://github.com/dacely-cloud/toiljs/pull/12)) by @BlobMaster41
- revert: drop the dev proxy (dev = plain Vite) ([#13](https://github.com/dacely-cloud/toiljs/pull/13)) by @BlobMaster41
- chore: unify test dirs (AssemblyScript specs under test/assembly) ([#14](https://github.com/dacely-cloud/toiljs/pull/14)) by @BlobMaster41
- feat(cli): brand color palette + tagline ([#15](https://github.com/dacely-cloud/toiljs/pull/15)) by @BlobMaster41
- fix(config): load toil.config via native ESM import ([#16](https://github.com/dacely-cloud/toiljs/pull/16)) by @BlobMaster41
- fix(io): ambient globals via toiljs/globals (toil-env.d.ts = pure reference) ([#17](https://github.com/dacely-cloud/toiljs/pull/17)) by @BlobMaster41
- feat(scaffold): brand default app styles ([#18](https://github.com/dacely-cloud/toiljs/pull/18)) by @BlobMaster41
- fix(io): self-contained toil-env.d.ts (fixes TS2304) ([#19](https://github.com/dacely-cloud/toiljs/pull/19)) by @BlobMaster41
- fix: inline toil-env globals + spawn DEP0190 + drop Next mentions (0.0.3) ([#21](https://github.com/dacely-cloud/toiljs/pull/21)) by @BlobMaster41
- feat(create): scaffold the WASM server (toilscript) setup ([#22](https://github.com/dacely-cloud/toiljs/pull/22)) by @BlobMaster41
- feat: one-command client+server build; example mirrors server setup ([#23](https://github.com/dacely-cloud/toiljs/pull/23)) by @BlobMaster41
- chore: say toilscript not AssemblyScript; clarify server eslint ignore ([#24](https://github.com/dacely-cloud/toiljs/pull/24)) by @BlobMaster41
- fix(compiler): extensionless route imports (TS5097) ([#25](https://github.com/dacely-cloud/toiljs/pull/25)) by @BlobMaster41
- feat(client): prefetch route chunks for visible & hovered links ([#26](https://github.com/dacely-cloud/toiljs/pull/26)) by @BlobMaster41
- refactor(client): split runtime.tsx into focused modules ([#27](https://github.com/dacely-cloud/toiljs/pull/27)) by @BlobMaster41
- feat(compiler): user-owned public/index.html template + static assets ([#28](https://github.com/dacely-cloud/toiljs/pull/28)) by @BlobMaster41
- feat(client): user-owned entry (client/toil.tsx), styles/components dirs, public/images, prettier HTML ([#29](https://github.com/dacely-cloud/toiljs/pull/29)) by @BlobMaster41
- feat(client): Toil native global + style-import types (TS2882) ([#30](https://github.com/dacely-cloud/toiljs/pull/30)) by @BlobMaster41
- feat(compiler): unified build/ output (build/client + build/server) ([#31](https://github.com/dacely-cloud/toiljs/pull/31)) by @BlobMaster41
- feat(cli): style-compiler choice, Tailwind, and toiljs configure ([#32](https://github.com/dacely-cloud/toiljs/pull/32)) by @BlobMaster41
- chore: strip inline comments (TSDoc only) + server tsconfig for toilscript ([#33](https://github.com/dacely-cloud/toiljs/pull/33)) by @BlobMaster41
- feat(compiler): move public/ under client (client/public) ([#34](https://github.com/dacely-cloud/toiljs/pull/34)) by @BlobMaster41
- fix(client): navigate via startTransition (kill Suspense flash) ([#35](https://github.com/dacely-cloud/toiljs/pull/35)) by @BlobMaster41
- fix(cli): robust toiljs configure + non-interactive flags ([#36](https://github.com/dacely-cloud/toiljs/pull/36)) by @BlobMaster41
- feat(client): Link forwards full anchor API + replace/prefetch ([#37](https://github.com/dacely-cloud/toiljs/pull/37)) by @BlobMaster41
- feat(client): NavLink (active class + aria-current) ([#38](https://github.com/dacely-cloud/toiljs/pull/38)) by @BlobMaster41
- feat(client): useRouter / usePathname / useSearchParams + history nav ([#39](https://github.com/dacely-cloud/toiljs/pull/39)) by @BlobMaster41
- feat(client): scroll management (top / restore / #hash) + scroll prop ([#40](https://github.com/dacely-cloud/toiljs/pull/40)) by @BlobMaster41
- feat(client): useNavigationPending() for loading indicators ([#41](https://github.com/dacely-cloud/toiljs/pull/41)) by @BlobMaster41
- feat(client): nested layouts (routes/**/layout.tsx) ([#42](https://github.com/dacely-cloud/toiljs/pull/42)) by @BlobMaster41
- feat(client): loading.tsx + error.tsx ([#43](https://github.com/dacely-cloud/toiljs/pull/43)) by @BlobMaster41
- feat(routing): optional catch-all [[...slug]] + route groups (group) ([#44](https://github.com/dacely-cloud/toiljs/pull/44)) by @BlobMaster41
- feat(create): AI-assistant helper files → .toil/docs ([#45](https://github.com/dacely-cloud/toiljs/pull/45)) by @BlobMaster41
- feat(create): AI assistant files are now selectable ([#46](https://github.com/dacely-cloud/toiljs/pull/46)) by @BlobMaster41
- feat(client): head/metadata API + file-based metadata ([#47](https://github.com/dacely-cloud/toiljs/pull/47)) by @BlobMaster41
- fix: audit findings ([#48](https://github.com/dacely-cloud/toiljs/pull/48)) by @BlobMaster41
- feat(compiler): image-import module declarations (svg/png/…) ([#49](https://github.com/dacely-cloud/toiljs/pull/49)) by @BlobMaster41
- feat(compiler): accept toiljs.config.* as well ([#50](https://github.com/dacely-cloud/toiljs/pull/50)) by @BlobMaster41
- refactor(client): organize src/client by feature ([#51](https://github.com/dacely-cloud/toiljs/pull/51)) by @BlobMaster41
- feat(compiler): clear error for empty import specifiers ([#52](https://github.com/dacely-cloud/toiljs/pull/52)) by @BlobMaster41
- feat(create): app template = the basic example (verbatim) ([#53](https://github.com/dacely-cloud/toiljs/pull/53)) by @BlobMaster41
- feat(create): explicit None option for AI assistant files ([#54](https://github.com/dacely-cloud/toiljs/pull/54)) by @BlobMaster41
- feat(create): scaffold .vscode/settings.json (workspace TS sdk) ([#55](https://github.com/dacely-cloud/toiljs/pull/55)) by @BlobMaster41
- feat(client): route data loaders (loader + useLoaderData) ([#56](https://github.com/dacely-cloud/toiljs/pull/56)) by @BlobMaster41
- refactor(create): single starter source (examples/basic/client), drop templates/ ([#57](https://github.com/dacely-cloud/toiljs/pull/57)) by @BlobMaster41
- chore: fix stale templates/app comments ([#58](https://github.com/dacely-cloud/toiljs/pull/58)) by @BlobMaster41
- feat(client): typed routes (Link/navigate hrefs + useParams) ([#59](https://github.com/dacely-cloud/toiljs/pull/59)) by @BlobMaster41
- docs: fill .toil/docs (real content, not TODO) ([#60](https://github.com/dacely-cloud/toiljs/pull/60)) by @BlobMaster41
- test: jsdom runtime tests (navigation / scroll / Link / NavLink) ([#61](https://github.com/dacely-cloud/toiljs/pull/61)) by @BlobMaster41
- feat(routing): template.tsx + global-error.tsx (+ loader spinner, eslint loader export) ([#62](https://github.com/dacely-cloud/toiljs/pull/62)) by @BlobMaster41
- fix(routing): instant page switches (no more freeze on navigation) ([#63](https://github.com/dacely-cloud/toiljs/pull/63)) by @BlobMaster41
- feat(client): <Image> + <Script> components ([#64](https://github.com/dacely-cloud/toiljs/pull/64)) by @BlobMaster41
- feat(loader): typed useLoaderData + cache control ([#65](https://github.com/dacely-cloud/toiljs/pull/65)) by @BlobMaster41
- feat(loader): useLoaderData(loader) form + allow revalidate export ([#66](https://github.com/dacely-cloud/toiljs/pull/66)) by @BlobMaster41
- feat(images): build-time image optimization (on by default) ([#67](https://github.com/dacely-cloud/toiljs/pull/67)) by @BlobMaster41
- feat(actions): mutations via useAction + <Form> ([#68](https://github.com/dacely-cloud/toiljs/pull/68)) by @BlobMaster41
- fix(loader): instant navigation (stop re-suspending no-loader routes) ([#69](https://github.com/dacely-cloud/toiljs/pull/69)) by @BlobMaster41
- feat(images): log optimized images during build ([#70](https://github.com/dacely-cloud/toiljs/pull/70)) by @BlobMaster41
- fix(routing): restore smooth nav transition (and keep loading spinners) ([#71](https://github.com/dacely-cloud/toiljs/pull/71)) by @BlobMaster41
- feat(dev): error overlay for uncaught render/async errors ([#73](https://github.com/dacely-cloud/toiljs/pull/73)) by @BlobMaster41
- feat(routing): parallel + intercepting routes ([#72](https://github.com/dacely-cloud/toiljs/pull/72)) by @BlobMaster41
- feat(head): metadata API (export const metadata / generateMetadata) ([#74](https://github.com/dacely-cloud/toiljs/pull/74)) by @BlobMaster41
- feat(seo): per-route build-time SEO + AI/social toolset ([#75](https://github.com/dacely-cloud/toiljs/pull/75)) by @BlobMaster41
- feat(fonts): preload bundled fonts at build (+ log) ([#77](https://github.com/dacely-cloud/toiljs/pull/77)) by @BlobMaster41
- fix(loader): show loading.tsx when revalidating the current route ([#76](https://github.com/dacely-cloud/toiljs/pull/76)) by @BlobMaster41
- feat(routing): opt-in animated view transitions ([#78](https://github.com/dacely-cloud/toiljs/pull/78)) by @BlobMaster41
- fix(head): per-route metadata wins over layout useHead defaults ([#79](https://github.com/dacely-cloud/toiljs/pull/79)) by @BlobMaster41
- fix(compiler): stop editors flagging route exports (metadata/loader/…) as unused ([#80](https://github.com/dacely-cloud/toiljs/pull/80)) by @BlobMaster41
- fix(routing): wire slots into mount, stop @slot routes recursing; full feature demo ([#82](https://github.com/dacely-cloud/toiljs/pull/82)) by @BlobMaster41
- fix(build): resolve node-polyfill shims for symlinked consumers; absolute demo asset paths ([#83](https://github.com/dacely-cloud/toiljs/pull/83)) by @BlobMaster41
- docs: README ([#81](https://github.com/dacely-cloud/toiljs/pull/81)) by @BlobMaster41
- feat(cli): add `toiljs doctor` ([#84](https://github.com/dacely-cloud/toiljs/pull/84)) by @BlobMaster41
- feat(cli): add `toiljs update` ([#85](https://github.com/dacely-cloud/toiljs/pull/85)) by @BlobMaster41
- feat(search): build-time page search + usePageSearch ([#86](https://github.com/dacely-cloud/toiljs/pull/86)) by @BlobMaster41
- fix(pkg): correct package description ([#87](https://github.com/dacely-cloud/toiljs/pull/87)) by @BlobMaster41
- fix(compiler): resolve broken vite-imagetools/client type reference ([#90](https://github.com/dacely-cloud/toiljs/pull/90)) by @BlobMaster41
- style: fix syntax ([#89](https://github.com/dacely-cloud/toiljs/pull/89)) by @BlobMaster41
- fix(readme): absolute logo URL for npm ([#91](https://github.com/dacely-cloud/toiljs/pull/91)) by @BlobMaster41
- build(cli): bundle the CLI, stop @clack leaking into consumers ([#93](https://github.com/dacely-cloud/toiljs/pull/93)) by @BlobMaster41
- feat(head): component metadata (useMetadata/<Metadata>) + href() helper ([#92](https://github.com/dacely-cloud/toiljs/pull/92)) by @BlobMaster41
- feat(ssg): build-time prerender for dynamic routes via generateStaticParams ([#94](https://github.com/dacely-cloud/toiljs/pull/94)) by @BlobMaster41
- feat(routing): loader transition off by default (opt-in client.transitions) ([#95](https://github.com/dacely-cloud/toiljs/pull/95)) by @BlobMaster41
- fix(routing): no empty page on navigation + fade-in ([#96](https://github.com/dacely-cloud/toiljs/pull/96)) by @BlobMaster41
- feat(seo): full page index in llms.txt (static + SSG, with metadata) ([#97](https://github.com/dacely-cloud/toiljs/pull/97)) by @BlobMaster41
- feat(dev): dev toolbar (Phase 1) ([#98](https://github.com/dacely-cloud/toiljs/pull/98)) by @BlobMaster41
- feat(dev): dev toolbar Data + Head/SEO tabs (Phase 2) ([#99](https://github.com/dacely-cloud/toiljs/pull/99)) by @BlobMaster41
- feat(devtools): AI assist + command palette (Phase 3) ([#100](https://github.com/dacely-cloud/toiljs/pull/100)) by @BlobMaster41
- docs(devtools): README section + export AiProvider for typed config ([#101](https://github.com/dacely-cloud/toiljs/pull/101)) by @BlobMaster41
- fix(devtools): cache getSnapshot to stop Data-tab infinite loop ([#102](https://github.com/dacely-cloud/toiljs/pull/102)) by @BlobMaster41
- fix(devtools): show vite version + tidy no-loader Data tab ([#104](https://github.com/dacely-cloud/toiljs/pull/104)) by @BlobMaster41
- fix(routing): hold previous page during navigation instead of blanking ([#103](https://github.com/dacely-cloud/toiljs/pull/103)) by @BlobMaster41
- feat(routing): prefetch loader data on hover so navigation feels instant ([#105](https://github.com/dacely-cloud/toiljs/pull/105)) by @BlobMaster41
- refactor(routing): drop the page fade-in ([#106](https://github.com/dacely-cloud/toiljs/pull/106)) by @BlobMaster41
- fix(pkg): add repository field for npm provenance ([#107](https://github.com/dacely-cloud/toiljs/pull/107)) by @BlobMaster41




All notable changes to this project will be documented in this file.

This changelog is automatically generated from merged pull requests.
