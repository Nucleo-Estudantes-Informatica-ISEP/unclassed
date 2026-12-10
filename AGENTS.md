# AGENTS.md

Reference for AI agents and humans working in this repository. `README.md` covers setup; this file covers workflow, stack, layer boundaries, documentation, and operational gotchas.

---

## Contribution workflow

For each task:

1. Always create a branch from `dev` named `<type>/<short-kebab-case-description>`, following [Conventional Branch](https://conventionalbranch.org/). Never use an untyped branch name:
   - `feature/` or `feat/` — new functionality
   - `bugfix/` or `fix/` — bug fixes
   - `hotfix/` — urgent production fixes
   - `refactor/` — behavior-preserving code restructuring
   - `release/` — release preparation
   - `docs/` — documentation-only changes
   - `chore/` — tooling, configuration, and other maintenance
2. Commit with [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `build:`, `chore:`, ...):
   - No AI co-author trailer.
   - Subject under 72 characters.
   - Split unrelated changes into separate commits.
3. Push branch and open pull request into `dev`, never `main`.

### CI/CD and test-first workflow

- Prefer TDD for bug fixes, matching rules, state transitions, locks, and authorization: first add a focused failing regression, implement the smallest correction, then refactor while the suite stays green. If a failure cannot be reproduced without a hosted dependency, document the limitation and add the nearest deterministic test plus a staging procedure.
- Every non-trivial behavior change needs a regression test. A green build without tests is not completion.
- PRs target `dev`; reviewed release promotion controls production. Dependabot targets `dev`, groups patch/minor maintenance, and leaves major framework/toolchain migrations for explicit planned work.
- Required CI uses a frozen install and runs lint, typecheck, all tests, schema validation, production build, a non-root Docker image build, Gitleaks, and CodeQL on every PR. Never disable or bypass a gate to make a PR green.
- Production schema changes require `schema:audit`, a backup, `schema:deploy`, and post-deploy verification. Only the selected scheduler owner may run internal jobs.

---

## Stack

| Layer | Technology |
| --- | --- |
| Framework | Next.js 16, App Router, React 19 |
| Language | TypeScript |
| Styling | Tailwind CSS 4, Radix UI, shadcn-style primitives |
| Database | MongoDB via Prisma 6 (`prisma/schema.prisma`) |
| Auth | NextAuth 5 beta + AuthNEI OIDC through ZITADEL |
| Validation | Zod; React Hook Form in client forms |
| Matching | Pure graph/algorithm domain core with a Prisma-backed application orchestrator |
| Background work | In-process cron scheduler with MongoDB-backed locks |
| Email | Nodemailer |
| Package manager | pnpm 9 (`packageManager` in `package.json`) |
| Deploy | Docker standalone build, Docker Compose, Vercel config |

Node.js `>=20.9.0` required. Prefer `pnpm`; `package-lock.json` is legacy and `pnpm-lock.yaml` is canonical.

## Common commands

```bash
pnpm dev        # Next.js development server
pnpm lint       # ESLint
pnpm typecheck  # tsc --noEmit
pnpm test       # Vitest unit test suite (fast, database-independent)
pnpm test:unit  # alias for unit test suite
pnpm test:integration # Vitest integration tests against MongoDB replica set
pnpm test:e2e   # Playwright against a disposable unclassed_e2e replica-set database
pnpm build      # production build; see Gotchas
pnpm generate   # Prisma client generation
pnpm sync       # compatibility alias for schema:deploy
pnpm schema:validate # validate schema without touching MongoDB
pnpm schema:audit # report index/data conflicts without mutation
pnpm schema:deploy # validate, db push, and apply versioned MongoDB indexes
pnpm seed       # seed subjects and classes
pnpm start      # serve production build
```

Removed legacy `populate`, `test-cron`, and `test-cron-system` commands must not be reintroduced unless their implementation and tests are committed in the same change.

## Architecture

### Layout

```text
src/
├── application/   # use-case orchestration and persistence/notification adapters
├── app/          # App Router pages, layouts, and API routes
├── components/   # shared/client UI
├── config/       # app configuration
├── context/      # React context providers
├── domain/       # pure graph structures and matching algorithms (never Prisma)
├── hooks/        # client hooks
├── lib/          # Prisma singleton, OIDC helpers, startup, request-auth (apiAccess), generic utilities
│   └── components/ui/ # reusable UI primitives
├── schemas/      # reusable Zod schemas
├── services/     # matching, cron, mail, session, cache, trigger logic
└── types/        # shared and NextAuth type declarations

prisma/           # MongoDB schema, seed, reset helper
data/             # static subject data
docs/architecture.md # Runtime layer diagram
docs/database.md   # MongoDB schema notes
docs/decisions/    # Numbered architecture decision records
docs/domain-model/ # Mermaid domain diagram
```

### Request and data layers

Routes use `defineHandler` (`src/lib/defineHandler.ts`) to authenticate through `authorizeRequest`, parse JSON with a Zod `schema`, optionally apply resource `authorize` checks, and map errors. Handlers call application services/repositories and return a `Response`; status codes, headers, cookies and redirects are preserved. Swap routes share this wrapper through `createSwapRequestHandlers`.

- Session writes always enforce same-origin validation through `defineHandler`; route options cannot disable it. Preserve every route's admin/cron/rate-limit policy and service ownership checks.
- Use `auth: false` only for public endpoints or NextAuth protocol handlers that own authentication. `auth: { requireAuth: false }` still resolves optional session/cron identity (for example, detailed health status).
- Use `schema` for JSON bodies. Malformed JSON returns 400; default schema failures return `{ error: "Validação falhou" }` without Zod issues. `onError` maps domain errors or existing response contracts and may return undefined to use the shared mapping. Unexpected errors return a generic 500.
- Browser components and hooks use `httpClient` (`src/lib/httpClient.ts`) with a response type, such as `httpClient.get<MyDto>(url)`. Its get/post/patch/put/delete methods serialize JSON, preserve request options and throw `HttpError` with status, parsed body and response headers for HTTP failures. A 204 response resolves to undefined; use `void` when expecting no body. Generic response types describe the contract; they do not validate server data at runtime.

- Use `src/lib/prisma.ts` for normal application database access. It is the shared Prisma singleton; never create a new `PrismaClient` in a route or ordinary service.
- `CronScheduler` owns polling/timers only. `src/services/cron/` owns registry state, database leases, execution records/stats, and job business handlers; all database-backed modules reuse the shared Prisma singleton.
- Prisma and server services belong only in server-side code—never client components or browser hooks.
- Put pure domain logic in `src/domain/`, use-case orchestration in `src/application/`, and reusable infrastructure logic in `src/services/`; do not duplicate logic across API routes.
- Put reusable Zod schemas in `src/schemas/`. Legacy inline schemas exist, but do not create a second copy of a rule already defined there.
- Reuse `src/lib/components/ui/` primitives and existing Tailwind patterns before adding UI abstractions.

### Matching domain

- A `SingleSwapRequest` is scoped to a subject/current class; its `graphPartition` is `subject-<subjectId>`.
- A `BundleSwapRequest` moves a student across a year's classes; its partition is year-based.
- `MatchingOrchestrator` loads requests, delegates compatibility/cycle work to `src/domain/matching/algorithms.ts`, records `Match` documents, and manages provisional-match upgrades/expiry.
- `src/domain/graph/` and `src/domain/matching/` stay pure and synchronous; never import Prisma, email, or framework modules there.
- Users with blocking accepted matches cannot create new requests. Reuse `hasBlockingAcceptedMatch()`.
- Creating a request calls `triggerImmediateMatching()` asynchronously. Keep matching non-blocking: request creation must not wait for background matching.
- Batch matching, provisional cleanup, and health checks run through `CronJobHandlers`; `CronScheduler` schedules them and `JobLock` uses `CronLock` documents to prevent concurrent execution. Do not bypass the lock module.

## Authentication and authorization

Three distinct mechanisms coexist. Do not conflate them:

1. **External identity:** AuthNEI OIDC via ZITADEL in `src/auth.ts`. The provider supplies verified identity claims; `syncLocalUserFromOidc()` creates or links local `User`/`UserIdentity` records.
2. **Application session:** NextAuth JWT session. `getServerSession()` resolves the NextAuth session, then reloads the local database user. Use it for user/admin authorization; `session.id` is the local MongoDB user id and `session.role` is `USER` or `ADMIN`.
3. **Scheduled-machine access:** `CRON_SECRET` bearer authentication, checked through `authorizeRequest()`/ `hasValidCronSecret()`. It is for trusted cron callers, not a user session and not authorization for normal browser routes.

Rules:

- Preserve the ZITADEL `email_verified` gate.
- Authentication is OIDC-only through AuthNEI/ZITADEL. Do not reintroduce local password authentication or a `User.password` field without an explicit product decision.
- Use `defineHandler()` backed by `authorizeRequest()` (`src/lib/apiAccess.ts`) for every route's session/admin/cron decision and same-origin checks. `apiAccess` remains the single authorization layer; do not hand-roll `getServerSession()`/role checks inline in a route.
- For session-authenticated writes, retain the wrapper default `enforceSameOriginForSessionWrites: true` so unsafe methods (non-GET/HEAD/OPTIONS) are rejected with `403` when the request's origin doesn't match the app's.
- Never expose OIDC tokens, `AUTH_SECRET`, `CRON_SECRET`, SMTP credentials, or database URLs to clients or logs.
- GlitchTip is an optional Coolify service. `src/lib/sanitizeMonitoringEvent.ts` is the SDK privacy boundary for exceptions and forwarded Pino logs; preserve exception stacks and correlation IDs while excluding request/user payloads. Server and browser DSNs are set separately, and browser values are build-time configuration.
- Use `src/lib/logger.ts` for server logs. `defineHandler` supplies request context through `withRequestLogContext`; matching and scheduled jobs use `withJobExecution`. Log only approved metadata, and use `safeError` for exception types instead of logging raw exceptions.
- AuthNEI is the source of truth for `name`, `email`, and email verification status. Unclassed may retain local copies for synchronization or compatibility, but these fields must not be editable through Unclassed profile preferences. `phone` remains Unclassed-owned and editable because the current OIDC integration does not request or synchronize the `phone` or `phone_verified` claims. `emailNotifications` and `sharePhoneOnMatch` are also Unclassed-owned preferences.
- Ordinary page and API requests renew expired provider tokens in `src/proxy.ts` (`syncSessionCookieInProxy` + `src/lib/auth-refresh.ts`) so rotated AuthNEI refresh tokens and refreshed roles reach both the browser `Set-Cookie` header and the forwarded request `Cookie` header. Keep `src/lib/auth-refresh.ts` and `src/lib/session-cookie.ts` free of `@/lib/env` and Prisma imports so `src/proxy.ts` stays lightweight and fails open on seasonal closure. Sign-out evicts cached rotations and revokes the provider refresh token via `/oauth/v2/revoke`. See [docs/auth-session-lifecycle.md](docs/auth-session-lifecycle.md).

## API conventions

- Validate request bodies with Zod.
- Check ownership server-side—never trust browser-supplied `userId`.
- Validate referenced MongoDB documents before creating relationships.
- Return explicit response statuses: `400` invalid input, `401` no session, `403` insufficient authority/origin, `404` missing resource, `409` state conflict, `500` unexpected failure.
- Use the established failure shape `{ error: string }` for new routes. Legacy routes vary; do not spread that inconsistency.
- Keep Portuguese wording consistent in user-facing pages and API messages. Code identifiers and comments remain English.
- Use `@/` for `src/` imports. Keep imports formatted by Prettier.
- Avoid `any`; ESLint treats explicit `any` as an error.
- Do not make an internal HTTP request from server code when an existing service can be called directly.

## Documentation standard

Documentation should answer a future contributor's first question without duplicating implementation details.

- Update `README.md` when a user-visible capability, setup prerequisite, environment variable, script, route, deployment requirement, or operational workflow changes.
- Update this `AGENTS.md` when the stack, layer map, contribution/verification workflow, architectural boundary, or persistent gotcha changes.
- Keep documentation adjacent to its audience: public setup and operations in `README.md`; contributor rules and architecture here; domain diagrams in `docs/domain-model/`; code-specific rationale beside the code.
- Record accepted architectural decisions as numbered ADRs in `docs/decisions/`.
- Document why for non-obvious constraints, especially auth boundaries, lifecycle-managed clients, cron locks, data integrity rules, and security decisions. Do not restate code line-by-line.
- Keep examples runnable and command names synchronized with `package.json`.
- In the same change that alters behavior, update relevant docs. Do not defer known documentation drift to a follow-up.
- Refresh this guide when the matching-engine refactor lands; its layer map and gotchas describe the current implementation, not a planned target architecture.

## Database and environment

The datasource is MongoDB, which Prisma Migrate does not support. Schema changes use `prisma db push` through `pnpm schema:deploy` (`pnpm sync` is only a compatibility alias), with ordered records in `prisma/schema-changes/`, a hash in `prisma/schema-manifest.json`, and explicit index application. Update the schema, add the next record/hash, regenerate Prisma Client, and keep seed data compatible.

Schema and production-data changes are consequential. Do not run `pnpm schema:deploy`, `pnpm sync`, `pnpm seed`, or `prisma/reset.ts` against a shared/production database without explicit authorization, a backup, a clean `pnpm schema:audit`, and a confirmed `DATABASE_URL`. Preserve MongoDB `@db.ObjectId` compatibility with existing data.

Read environment variables server-side only. `.env.example` is source of truth for documented configuration; update it when adding/removing/renaming a variable.

## Verification

For documentation-only changes (including `AGENTS.md`, `README.md`, and `docs/`), verify changed content, links, filenames, and `git diff --check`. Local application installs, lint, typecheck, tests, builds, audits, schema/migration checks, Docker builds, and runtime smoke checks are unnecessary. CI still runs its configured checks on the PR.

Before finishing a change:

1. Run `pnpm lint`.
2. Run `pnpm typecheck`.
3. Run `pnpm test` for every change. Prefer writing the focused regression first when practical.
4. Run `pnpm schema:validate` and `pnpm build` for configuration, route, schema, or rendering changes. Typecheck remains a separate required gate.
5. Run `actionlint .github/workflows/*.yml` for GitHub Actions changes.
6. Exercise changed behavior through `pnpm dev`: interact with UI changes and make a real request for API changes, checking both response body and status.
7. State exactly what could not be exercised (for example, real OIDC, SMTP, cron, or production MongoDB) rather than implying it passed.

`pnpm test` (or `pnpm test:unit`) runs Vitest over unit test files (`*.test.ts`/`*.spec.ts`, excluding `*.integration.test.ts`) fast and without database dependencies. `pnpm test:integration` runs integration tests (`tests/integration/**/*.integration.test.ts`) against a MongoDB replica set (`DATABASE_URL` must point to an isolated database with "test" or "integration" in its name). Direct `prisma` access is confined to `src/application/repositories/`; tests and test helpers use repository abstractions. Colocate a unit test next to the file it covers; import `test` from `vitest`, and use either Vitest expectations or `node:assert`. Coverage is still thin — add a focused regression test for non-trivial pure logic or a regression fix, but don't assume prior behavior is covered just because the suite is green.

Playwright specs in `tests/e2e/` run separately from Vitest. See [Development fixtures](README.md#development-fixtures) for local setup and the real AuthNEI staging smoke. The required PR quality check depends on the Playwright result.

## Gotchas

- The proxy serves the seasonal closure notice for app pages. API routes still receive request IDs and continue normally.

- `CronScheduler` start/stop manages timers only; registry, lock, execution-store, and handler changes belong in their modules under `src/services/cron/`.
- Keep the startup completion flag, cron scheduler singleton, shutdown-hook registration, and AuthNEI refresh coordinator state (`src/lib/auth-refresh.ts`) shared on `globalThis` within the Node.js process because Next.js can load proxy, instrumentation, App Router pages, and route handlers in separate bundles.
- `ENABLE_CRON_SCHEDULER=true` starts in-process jobs. Avoid multiple local instances against one database unless testing lock behavior.
- A green `pnpm build` is not a substitute for the separate required `pnpm typecheck` gate.
- `/api/matching` and detailed `GET /api/health` accept the cron bearer secret. `/api/admin/cron` requires an `ADMIN` session. Keep those boundaries separate. See the [security audit](docs/security-audit-98.md) for the route inventory.
- `src/app/api/test-matches/route.dev.ts` and `prisma/reset.ts` are development/destructive surfaces. `next.config.ts` only recognizes the compound `dev.ts` route extension in the development server, and the route must also use `authorizeRequest({ devOnly: true })`. Preserve both controls.
- `src/app/api/auth/test-session/route.dev.ts` is a development fixture bootstrap. It authenticates POST and DELETE with `E2E_TEST_SECRET` before a session exists and permits writes only to the dedicated `unclassed_e2e` database. The secret gates fixture bootstrap only. Application-session and cron access decisions use `authorizeRequest()`.
- `scripts/` is ignored by Git. Do not put required product code or tests there unless its ignore rule changes in the same scoped task.
- Docker relies on Next standalone output. Verify deployment-sensitive environment/startup changes with `pnpm build` and, when practical, the Docker path.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Issue and pull request writing

- Use action-oriented titles prefixed with `[Type]` for tasks or `[Bug]` for bugs.
  For tasks, include context, scope, acceptance criteria and applicable dependencies.
  For bugs, include reproduction steps, expected and actual behavior, and environment.
- Use Conventional Commit PR titles and include Issue (when applicable), Summary,
  Tests, Manual testing steps, Configuration / migration, and Observations.
  Report the checks from Verification that apply and any outstanding checks.
  For schema changes, describe the `pnpm schema:deploy` steps, versioned record in
  `prisma/schema-changes/`, and updated hash in `prisma/schema-manifest.json`.
- For PRs addressing an issue, establish and verify the GitHub Development link.
  A closing keyword alone does not establish it for PRs targeting `dev`.

## Pull request metadata

- Whenever opening a pull request, add the applicable existing repository
  labels. Follow the repository's label conventions; do not leave the PR
  unlabeled.
- Assign every pull request to its creator (the GitHub PR author). Read the PR
  author from GitHub and use that account; use `--add-assignee @me` only when
  the authenticated account is the PR author.
- Link the issue the PR addresses through GitHub's **Development** relationship
  and verify that the link exists. A plain `Refs #N` mention is not sufficient.
  Use a closing keyword when the PR completes the issue, or explicitly link it
  through Development for partial work. For a non-default target branch,
  explicitly establish the Development link rather than relying on a closing
  keyword. Do not link a parent for closure unless its full scope is completed.
- Verify the labels, creator assignment and Development issue link before
  reporting the PR as opened.
