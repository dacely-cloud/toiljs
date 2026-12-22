# Rate limiting

**Rate limiting caps how often one client can call a route.** You add the `@ratelimit` decorator to a route, and the edge rejects a client that goes over the limit **before your code runs**.

## Why you want it

Some routes are attractive to abuse. A login route invites password guessing (a "brute-force" attack: trying thousands of passwords). A "send me a code" route invites spam. A public write endpoint invites floods. Rate limiting puts a hard ceiling on how fast any single client can hammer a route, so an attacker cannot try millions of guesses and a script cannot drown your app.

Because it runs at the edge before your handler (and before the auth check), an over-the-limit request costs you almost nothing: your WebAssembly code never even wakes up.

## How: the `@ratelimit` decorator

Put it above a route, alongside the verb decorator (`@get`, `@post`, and so on):

```ts
import { Response, RouteContext } from 'toiljs/server/runtime';

@rest('auth')
class Auth {
    // At most 5 login attempts per 60 seconds, per client.
    @ratelimit(RateLimit.SlidingWindow, 5, 60)
    @post('/login')
    login(ctx: RouteContext): Response {
        // ...only runs if the caller is under the limit...
        return Response.text('ok\n');
    }
}
```

The shape is `@ratelimit(strategy, limit, window)`:

- **`strategy`** is a `RateLimit` value: `RateLimit.FixedWindow`, `RateLimit.SlidingWindow`, `RateLimit.TokenBucket`, or `RateLimit.TrailingWindow`. It is an ambient global, so you do not import it.
- **`limit`** and **`window`** are two whole numbers. Their exact meaning depends on the strategy (see the table below). Fixed and sliding windows count aligned buckets; `TrailingWindow` enforces the exact trailing period.

Both numbers may be literals, named constants or constant expressions (`5 * MINUTE`). A decorator the compiler cannot turn into a guard is a **compile error**, so a route never ships without the limit you wrote.

Put it on a `@rest` or `@service` **class** to cover every route in it. Each route still has its own budget, and a route with its own `@ratelimit` uses that one instead.

## What a rejected request looks like

When a client is over the limit, the edge returns **`429 Too Many Requests`** with a **`Retry-After`** header telling the client how many whole seconds to wait before trying again. Your handler does not run.

```mermaid
flowchart TD
    R["Request to a<br/>rate-limited route"] --> C{"This client<br/>under the limit?"}
    C -->|Yes| A["Run @auth, then your handler"]
    C -->|No| L["429 Too Many Requests<br/>Retry-After: 30"]
```

A `429` is the standard "slow down" status. A well-behaved client library will read `Retry-After` and back off automatically.

## The four strategies

A **window** is a slice of time the limiter counts within. The strategies differ in how they draw those slices.

| Strategy | `limit`, `window` mean | Behavior |
| --- | --- | --- |
| `FixedWindow` | `limit` events per `window` seconds | Cheapest. Counts in fixed wall-clock buckets (for example, each minute on the clock). A caller who times a burst around a bucket boundary can briefly get up to ~2x `limit` across two adjacent buckets. |
| `TrailingWindow` | Exact count in the preceding `window` seconds | Strict trailing bound; stores accepted timestamps. |
| `SlidingWindow` | `limit` events per `window` seconds | Smooths that boundary spike by weighting the previous window. An approximation: it can exceed N in a trailing period. |
| `TokenBucket` | `limit` = burst size, `window` = refill rate **per second** | Allows an initial burst of up to `limit`, then refills at a steady `window` tokens per second. Good for APIs that are bursty but must stay bounded on average. |

Examples:

```ts
// 100 requests per minute, smoothed. A good default for a public API.
@ratelimit(RateLimit.SlidingWindow, 100, 60)

// Burst of 20, then 5 per second sustained.
@ratelimit(RateLimit.TokenBucket, 20, 5)

// Exactly 3 per hour, cheapest counting.
@ratelimit(RateLimit.FixedWindow, 3, 3600)
```

Use `TrailingWindow` when the requirement is at most N accepted events in every
trailing period, such as ten posts per hour. `SlidingWindow` uses two weighted
buckets in both development and the native host; it smooths bursts but does not
enforce that exact bound.

```ts
@ratelimit(RateLimit.TrailingWindow, 10, 3600)
```

`TrailingWindow` counts accepted timestamps in `(now - window, now]`. Denials do
not extend the interval, and `Retry-After` reports when the earliest counted
event expires, rounded up to seconds. It uses O(limit) timestamps per identity.
On the native host, active histories are retained when the key table is full;
unseen identities are refused until a history expires. Deploy the updated native
host and ToilScript compiler together before using strategy tag 3.

## How a client is identified

By default the limiter keys on the **client IP address**: specifically the network peer address the edge actually observed, not a header like `X-Forwarded-For` (which a client can forge). That is what makes this a real abuse control: a caller cannot reset their own bucket by lying in a header.

The count is **exact across all of the edge's workers**: a given IP always maps to one authoritative place that keeps the count, so the limit is global for the route, not per worker. And each rate-limited route has its **own independent limiter**: a limit on `/login` does not eat into `/signup`'s budget.

Only routes that opt in with `@ratelimit` pay any cost; everything else runs on the untouched fast path.

## Per-user limits with a custom key

The `@ratelimit` decorator always keys on the client IP. Sometimes you want to limit by **account** instead: "at most 5 password changes per user per hour," no matter which IP the user comes from. The runtime supports this through a callable you invoke yourself, `RateLimitService.guardKeyed`. The decorator does not yet expose keyed limiting, so this callable is how you get it today.

Like `crypto` and `AuthService`, `RateLimitService` and the `RateLimit` enum are **ambient globals**: use them with no import.

```ts
// Signature (ambient global; no import):
RateLimitService.guardKeyed(
    routeId: i32,    // a stable integer naming this limiter (see below)
    strategy: i32,   // a RateLimit value: FixedWindow / SlidingWindow / TokenBucket
    limit: i32,
    window: i32,
    key: string,     // the identity to limit by; an empty string falls back to the peer IP
): Response | null
```

It returns `null` when the caller is under the limit (proceed), or a ready-made **`429`** `Response` (with a `Retry-After` header) when they are over it. You call it near the top of your handler and **early-return** the response when it is non-null:

```ts
import { Response, RouteContext } from 'toiljs/server/runtime';

@rest('account')
class Account {
    @auth
    @post('/change-password')
    changePassword(ctx: RouteContext): Response {
        // Key the limit on the logged-in user's stable id (hex form), so the
        // budget follows the account across devices and IP addresses.
        const key = AuthService.hasSession() ? AuthService.userId()!.toHex() : '';

        // At most 5 attempts per user per hour. routeId 1001 names THIS limiter.
        const limited = RateLimitService.guardKeyed(1001, RateLimit.SlidingWindow, 5, 3600, key);
        if (limited != null) return limited; // over the limit: 429, the handler stops here

        // ...under the limit and authenticated: do the work...
        return Response.text('password changed\n');
    }
}
```

A few things to know:

- **`routeId` names the counter.** Each distinct `routeId` is an **independent** limiter, scoped to your app (it never collides with another tenant's). Pick a stable integer per logical limiter and keep it constant, use a different value from any other keyed limiter you add, and avoid reusing a value the `@ratelimit` decorator already assigned to a route.
- **An empty `key` falls back to the peer IP,** so `guardKeyed(..., '')` behaves like the decorator's default. Handle the not-logged-in case explicitly (as above) rather than passing a blank string by accident.
- **You control the ordering.** Unlike the decorator (which the compiler always places before `@auth`), a manual `guardKeyed` runs wherever you put it. If you key on the user id, call it **after** `@auth` has established the session, as in the example.
- **Same strategies and meanings** as the decorator: see [the three strategies](#the-three-strategies) for what `strategy`, `limit`, and `window` do.

## Worked example: protecting login and a write route

Login is the classic case. This mirrors what the built-in auth system does for you (`register` and `login` already carry `@ratelimit(SlidingWindow, 5, 60)`), so you rarely have to add it there yourself. See [Using auth](../auth/usage.md).

For your own sensitive routes, the pattern is the same. Here a public "post a comment" endpoint is both rate-limited and auth-guarded:

```ts
import { Response, RouteContext } from 'toiljs/server/runtime';

@rest('comments')
class Comments {
    // 10 comments per minute per client, and you must be logged in.
    @ratelimit(RateLimit.SlidingWindow, 10, 60)
    @auth
    @post('/')
    create(ctx: RouteContext): Response {
        // Runs only if the caller is under the limit AND authenticated.
        return Response.text('posted\n');
    }
}
```

The order is fixed and safe: rate limiting runs **first** (so even unauthenticated floods are capped), then the `@auth` guard, then your handler. You do not manage that ordering.

## Choosing a limit

- **Login / signup / "send a code":** keep it tight. 5 to 10 per minute per client is plenty for a human and painful for a guesser.
- **Public read APIs:** a `SlidingWindow` of 60 to 300 per minute is a reasonable starting point; raise it if legitimate clients hit it.
- **Bursty clients (dashboards that fire several calls on load):** consider `TokenBucket` so a short burst is allowed but the sustained rate stays bounded.
- Start conservative and loosen if you see legitimate users getting `429`s. It is easier to relax a limit than to recover from an abuse incident.

## Gotchas and current limits

- **A class-level limit is per route, not shared.** `@ratelimit` on a class gives each of its routes a separate budget of that size.
- **Keyed on IP today.** The decorator keys on the client IP. Users behind a shared IP (a corporate network, a mobile carrier gateway) share a bucket, so do not set login limits so low that a busy office trips them. A per-user key (limiting by account instead of IP) exists in the runtime but is not yet exposed through the decorator. You can still get per-user limiting today by calling [`RateLimitService.guardKeyed`](#per-user-limits-with-a-custom-key) directly.
- **`TokenBucket`'s second number is a rate, not a duration.** For the bucket, `window` means "tokens refilled per second", not "seconds". Re-read the table if it surprises you.
- **Same behavior in dev.** `toiljs dev` runs a single-process mirror of all three strategies, so a limited route behaves the same locally as on the edge.

## Related

- [Auth, sessions, and `@user`](../auth/usage.md): `@ratelimit` runs before the `@auth` guard, so it protects the login itself.
- [Email](./email.md): pair `@ratelimit` with email triggers (verification codes, password resets) to blunt abuse.
- [Caching](./caching.md): the other pre-handler decorator. `@ratelimit` and `@auth` stop the build when malformed; a malformed `@cache` only means "not cached".
- [Every decorator](../concepts/decorators.md).
