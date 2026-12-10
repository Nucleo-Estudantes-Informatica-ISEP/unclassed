# AuthNEI session renewal and revocation

Records the ordinary-request token renewal design, defect fixes, and verification results for [#273](https://github.com/Nucleo-Estudantes-Informatica-ISEP/unclassed/issues/273) (follow-up from [#98](https://github.com/Nucleo-Estudantes-Informatica-ISEP/unclassed/issues/98)).

## Findings before fix

Tracing `next-auth@5.0.0-beta.32` (`auth()` with no arguments) and `@auth/core@0.41.3` against AuthNEI (ZITADEL) revealed five root causes that forced repeat sign-ins or left stale sessions behind:

1. **Refreshed tokens never reached the browser cookie on ordinary requests.** Server Components (`RootLayout`, `/dashboard`, `/matches`, `/profile`, `/requests`, `/statistics`, `/swap-requests`) and API Route Handlers (`authorizeRequest` -> `getServerSession`) called `auth()` with zero arguments. That code path parses the JSON session payload and discards `response.headers.getSetCookie()`, so rotated `refresh_token`, renewed `access_token`/`accessTokenExpiresAt`, refreshed `id_token`, and updated `authNeiRoles` were never persisted to the browser.
2. **Duplicate refreshes inside a single page render.** `RootLayout` and authenticated pages both call `getServerSession()` in the same request. Under ZITADEL's single-use refresh token rotation policy, the first call rotated the refresh token without persisting it; the second call sent the already-consumed refresh token and received `invalid_grant`, redirecting the user to `/login`.
3. **Concurrent request race under refresh token rotation.** Parallel API fetches (such as dashboard data queries or multiple tabs) carrying the same expired cookie sent simultaneous `POST /oauth/v2/token` requests with the same single-use refresh token, triggering reuse detection and token-family revocation.
4. **Dead cookies lingered after refresh failure.** On refresh failure, `callbacks.jwt` kept a non-null JWT with `error: "RefreshAccessTokenError"` and ordinary routes could not clear the browser cookie.
5. **Sign-out did not revoke the AuthNEI refresh token.** Local sign-out cleared the NextAuth cookie without calling ZITADEL's RFC 7009 revocation endpoint (`/oauth/v2/revoke`) or invalidating any in-process rotation cache.

## Ordinary-request renewal and revocation design

- **Proxy cookie synchronization (`src/proxy.ts` + `src/lib/session-cookie.ts`).** Every matched non-auth page and API request (`!pathname.startsWith("/api/auth")` and `!pathname.startsWith("/api/logout")`) inspects the protocol-matched Auth.js session cookie (`__Secure-authjs.session-token` on HTTPS/forwarded HTTPS, `authjs.session-token` on HTTP, including `@auth/core`-compatible `3936`-byte chunks).
  - Fresh cookies (`Date.now() < accessTokenRefreshAt`, where proactive skew is `min(30_000, floor(lifetime / 2))` so short-lived tokens never double-rotate inside one request) take the fast path with no provider call and no `Set-Cookie`, unless the token was locally revoked on sign-out.
  - Expired cookies refresh once via `refreshProviderToken()` (bounded by a 5s timeout per provider call), re-encode the updated JWT, rewrite the forwarded `Cookie` request header so all downstream `getServerSession()` calls in the same request read the fresh token, and emit `Set-Cookie` (expiring any obsolete chunks) so the browser persists the rotated token and updated roles.
  - Failed refreshes, locally signed-out tokens, or already-errored cookies strip the session cookie from the forwarded request and emit `Max-Age=0` deletions on the response so pages redirect to `/login` and APIs return `401`.
  - Protocol detection honors `X-Forwarded-Proto` only when `AUTH_TRUST_HOST=true` (otherwise using `AUTH_URL`/`NEXTAUTH_URL` or the request URL protocol).
  - Both modules stay free of `@/lib/env` and Prisma imports so `src/proxy.ts` remains lightweight and seasonal closure continues to fail open.
- **Single-flight deduplication, sign-out coordination, and rotation grace window (`src/lib/auth-refresh.ts`).** Coordinator state is stored on `globalThis` so separate Next.js bundles (proxy, App Router renders, Auth.js handlers) share it within the Node.js process:
  - Concurrent refreshes for the same refresh token (keyed by SHA-256 digest) await a single `POST /oauth/v2/token` + `GET /oidc/v1/userinfo` exchange.
  - Successful rotations are cached for at most `15s` (bounded by remaining time until `accessTokenRefreshAt` and capped at 500 entries) so overlapping requests already in flight from the browser before `Set-Cookie` is processed receive the rotated credentials instead of triggering reuse detection.
  - `userinfo` verification rejects missing or mismatched `sub` claims and non-`true` `email_verified` claims, and recalculates `authNeiRoles`/`role` from `AUTH_ROLE_CLAIM` on every refresh.
  - Failures are never cached in the grace window and always fail closed.
  - **Deployment topology:** Production Coolify deploys a single `app` container (`docker-compose.yaml`), where in-process coordination covers all requests. Multi-instance Docker deployments (`nginx.conf` / `deploy.sh`) use `ip_hash;` in the Nginx upstream block so concurrent requests from a client stay on one app process; non-sticky horizontal scaling would require a shared external store.
- **Auth.js fallback and sign-out revocation (`src/auth.ts`).** `callbacks.jwt` reuses `refreshProviderToken()` for direct `/api/auth/session` calls and returns `null` on failure, pre-errored tokens, or locally revoked tokens so `@auth/core` cleans the session cookie. `events.signOut` marks the refresh token and any rotated predecessor/in-flight successor as revoked in-process, evicts cached rotations, and performs a best-effort `POST /oauth/v2/revoke` (`token_type_hint=refresh_token`, 3s timeout, `client_secret_basic`, logging non-OK responses when `AUTH_DEBUG=true`).

## Recorded scenarios and verification results

### Automated verification (local)

Verified locally on macOS with Node.js, pnpm 9, ephemeral MongoDB 7 replica set, Next.js 16 dev server, Chromium (Playwright), and a local strict single-use rotating-refresh-token OIDC issuer (`tests/e2e/oidc-issuer.mjs`):

| Scenario | Coverage | Result |
| --- | --- | --- |
| Ordinary page & API refresh with token rotation | `src/lib/auth-refresh.test.ts`, `src/lib/session-cookie.test.ts`, `src/proxy.test.ts`, `tests/e2e/user/session-lifecycle.spec.ts` | Passed. Expired `/dashboard` navigation refreshes once, updates browser cookie and forwarded request header, and subsequent `/api/user/preferences` and `/dashboard` reload succeed with `refreshCalls=1`, `reuseAttempts=0`. |
| Non-rotating refresh token compatibility | `src/lib/auth-refresh.test.ts` | Passed. Preserves existing `refreshToken` and `idToken`/`idTokenHint` when omitted by provider. |
| Simultaneous requests under strict single-use rotation | `src/lib/auth-refresh.test.ts`, `tests/e2e/user/session-lifecycle.spec.ts` | Passed. Five concurrent `/api/user/preferences` requests carrying the same expired cookie all return `200`, persist the rotated cookie, and trigger exactly 1 provider refresh (`reuseAttempts=0`, `revoked=false`). Trailing requests within the 15s grace window reuse rotated credentials without calling the provider. |
| Admin role removal | `src/lib/auth-refresh.test.ts`, `src/lib/session-cookie.test.ts`, `tests/e2e/user/session-lifecycle.spec.ts` | Passed. Admin access to `/api/admin/cron` (`200`) immediately drops to `403` on the refreshing request after `"admin"` is removed from provider `userinfo`, while `/api/user/preferences` remains `200` and browser cookie persists `role: "USER"`. |
| Refresh failure and provider revocation | `src/lib/auth-refresh.test.ts`, `src/lib/session-cookie.test.ts`, `src/auth.test.ts`, `src/proxy.test.ts`, `tests/e2e/user/session-lifecycle.spec.ts` | Passed. `invalid_grant`, `userinfo` 401/500, `email_verified: false`, `sub` mismatch, missing refresh token, and pre-errored cookies fail closed (`401` on APIs, `/login` redirect on `/dashboard`) and clear browser cookies with `Max-Age=0`. |
| App-only sign-out and cookie replay | `src/lib/auth-refresh.test.ts`, `src/lib/session-cookie.test.ts`, `src/auth.test.ts`, `tests/e2e/user/sign-out.spec.ts`, `tests/e2e/user/session-lifecycle.spec.ts` | Passed. Clears local cookie, coordinates with in-flight refreshes, revokes the active refresh token at `/oauth/v2/revoke` (`revokeCalls=1`), and rejects replay of both the original pre-rotation cookie and the still-fresh post-rotation cookie (`401` + `Max-Age=0`). |
| Shared sign-out (Unclassed + AuthNEI) | `tests/e2e/user/sign-out.spec.ts`, `tests/e2e/user/session-lifecycle.spec.ts` | Passed. `/api/logout-url` sends the refreshed `id_token_hint` to `end_session_endpoint`, local sign-out revokes the refresh token and clears the cookie, and subsequent API/page access is denied. |
| Chunked session cookies (> 3936 bytes) | `src/lib/session-cookie.test.ts` | Passed. Reassembles chunked cookies, removes stale chunks when shrinking back to unchunked, and clears every chunk on revocation. |

### Hosted AuthNEI staging verification runbook

Hosted AuthNEI/ZITADEL (`https://auth.nei-isep.org` or an isolated staging ZITADEL project) and production ingress were not mutated or exercised directly from this local environment. Discovery metadata from `https://auth.nei-isep.org/.well-known/openid-configuration` confirmed `token_endpoint` (`/oauth/v2/token`), `userinfo_endpoint` (`/oidc/v1/userinfo`), `revocation_endpoint` (`/oauth/v2/revoke`, `client_secret_basic`), `end_session_endpoint` (`/oidc/v1/end_session`), `offline_access`, and `refresh_token`.

Run the following checklist against an isolated staging deployment and disposable AuthNEI test identity before closing out staging validation:

1. **Configure short access-token TTL in the isolated staging ZITADEL app** (for example 1–2 minutes) with refresh token rotation enabled and `offline_access` granted.
2. **Ordinary renewal:** Sign in as the staging test user, open `/dashboard`, wait past the access-token lifetime, navigate to `/matches` and reload `/dashboard`. Confirm `200` responses, a single `Set-Cookie: __Secure-authjs.session-token=...` update in DevTools Network, and no redirect to `/login`. Repeat across a second access-token lifetime to verify rotated refresh tokens persist.
3. **Simultaneous requests:** Wait past the access-token lifetime, then open `/dashboard` (or trigger parallel fetches to `/api/user/preferences`, `/api/matches`, `/api/dashboard/stats`). Confirm all requests succeed (`200`) without `invalid_grant` or repeat sign-in.
4. **Admin role removal:** Grant the NEI `admin` role to the staging identity, confirm `GET /api/admin/cron` returns `200`, remove the role in AuthNEI, wait past the access-token lifetime, and request `GET /api/admin/cron`. Confirm `403` on the first post-expiry request and `200` on `GET /api/user/preferences`.
5. **Provider revocation:** Revoke the staging user's session/refresh token (or deactivate the user) in AuthNEI, wait past the access-token lifetime, and request `GET /api/user/preferences` and `/dashboard`. Confirm `401` with `Set-Cookie` clearing `__Secure-authjs.session-token` (`Max-Age=0`) and redirect to `/login`.
6. **App-only and shared sign-out:** Sign in again, trigger "Terminar sessão só nesta aplicação" and confirm `/dashboard` redirects to `/login` while AuthNEI stays signed in for other apps and the revoked refresh token cannot renew. Sign in again, trigger "Terminar sessão nesta aplicação e no AuthNEI", and confirm redirect through `/oidc/v1/end_session` back to `/` with both Unclassed and AuthNEI sessions ended.
