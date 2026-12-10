# Unclassed

Unclassed is a class-swap platform for ISEP Informatics students. It lets students request either a swap for a single subject or a full class bundle swap, then uses an automated matching engine to discover direct, three-way, and larger exchange cycles.

The application is built as a Next.js App Router project with Prisma, MongoDB, NextAuth, and AuthNEI-based authentication. AuthNEI is currently implemented on top of ZITADEL. The user-facing interface is primarily in Portuguese and is tailored to the NEI-ISEP / ISEP context.

## Key Features

- Guided request wizard with branch-specific single-subject and full-bundle flows
- Ordered class preferences for both request types
- Automated graph-based matching with direct, three-way, and multi-way swap patterns
- Provisional matches that can later be upgraded into better outcomes
- Admin dashboard for monitoring matching, cron runs, and partition health
- Email notifications for match delivery
- Centralized authentication through AuthNEI
- Docker-ready deployment with health checks and standalone Next.js output

## Tech Stack

- Language: TypeScript
- Framework: Next.js 16 (App Router)
- Runtime: Node.js 20.9+
- UI: React 19, Tailwind CSS 4, Radix UI, Sonner
- Auth: NextAuth 5 beta with AuthNEI (currently backed by ZITADEL)
- Database: MongoDB via Prisma
- Data validation: Zod, React Hook Form
- Charts / admin UX: Recharts, TanStack Table, Cytoscape
- Email: Nodemailer
- Deployment: Docker, Docker Compose

## What the System Does

The core product flow is:

1. A student authenticates with the NEI centralized identity provider.
2. On first login, the app creates or links a local user record.
3. The student creates either:
   - a `SingleSwapRequest` for one subject, or
   - a `BundleSwapRequest` for a full class move.
4. Requests are partitioned into matching graphs:
   - single swaps by subject
   - bundle swaps by academic year
5. The matching engine searches for valid swap cycles and stores them as `Match` records.
6. Participants can accept or reject proposed matches.
7. The system records cron execution metadata, delivery logs, and partition performance stats for operational visibility.

## Repository Structure

```text
.
├── prisma/
│   ├── schema.prisma        # MongoDB schema and enums
│   ├── seed.ts              # Seeds subjects and classes
│   └── reset.ts
├── public/                  # Static assets
├── src/
│   ├── app/                 # Next.js App Router pages and API routes
│   ├── application/         # Matching orchestration and persistence adapters
│   ├── components/          # Shared UI and dashboard components
│   ├── config/              # App-level configuration
│   ├── context/             # Theme context
│   ├── domain/              # Pure graph structure and matching algorithms
│   ├── hooks/               # Client-side data hooks
│   ├── lib/                 # Auth, Prisma, startup, helpers
│   ├── middleware/          # Request validation helpers
│   ├── schemas/             # Zod schemas
│   ├── services/            # Email, caching, cron, and matching triggers
│   └── types/               # Session and NextAuth types
├── data/
│   └── subjects.json
├── docs/
│   ├── architecture.md      # Runtime layer diagram
│   ├── database.md          # MongoDB schema quirks and change process
│   ├── decisions/           # Architecture decision records
│   └── domain-model/        # Mermaid schema diagram
├── Dockerfile
├── docker-compose.yaml
├── docker-compose.override.yml
└── deploy.sh
```

## Core Domain Model

See the [Mermaid domain diagram](./docs/domain-model/domain-model.md), [database notes](./docs/database.md), [architecture diagram](./docs/architecture.md), and [decision records](./docs/decisions/) for contributor context.

The Prisma schema defines the following main entities:

- `User`: local application user, role, notification preferences, phone-sharing preference
- `UserIdentity`: external identity mapping between AuthNEI and the local user
- `Subject`: subject catalog such as `APROG`, `ESOFT`, etc.
- `Class`: class groups such as `1DA`, `2DB`, `3DL`
- `SingleSwapRequest`: one subject, one current class, multiple preferred target classes
- `BundleSwapRequest`: full class move within the same year
- `Match`: proposed or accepted swap between one or more participants
- `GraphPartition`: operational partition metadata for the matcher
- `CronExecution` and `CronLock`: scheduler telemetry and locking
- `MatchNotificationDelivery`: audit trail for sent notifications

Important enums:

- `TicketType`: `SPECIFIC_CLASS` or `ALL_CLASSES`
- `SwapPattern`: `DIRECT`, `THREE_WAY`, `MULTI_WAY`
- `MatchStatus`: `PROPOSED`, `ACCEPTED`, `REJECTED`, `COMPLETED`, `PROVISIONAL`, `UPGRADED`
- `Role`: `USER`, `ADMIN`

## Prerequisites

Before running the project locally, make sure you have:

- Node.js `>=20.9.0`
- `pnpm` enabled via Corepack, or npm if you prefer
- A MongoDB database
- AuthNEI / OIDC credentials for authentication
- SMTP credentials if you want email notifications to work

Recommended:

- Docker Desktop for containerized runs
- MongoDB Atlas or a local MongoDB instance

## Environment Variables

Copy the example file first:

```bash
cp .env.example .env
```

The main variables are:

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Prisma connection string for MongoDB |
| `APP_BASE_URL` | Yes | Server-side canonical app URL |
| `SEASONAL_CLOSURE_UNTIL` | Optional | Expected seasonal reopening, as an ISO 8601 timestamp with timezone |
| `NEXT_PUBLIC_APP_URL` | Yes | Public app URL used in links and client code |
| `AUTH_ISSUER_URL` | Yes | AuthNEI / OIDC issuer URL |
| `AUTH_CLIENT_ID` | Yes | OIDC client ID |
| `AUTH_CLIENT_SECRET` | Yes | OIDC client secret |
| `AUTH_SCOPES` | Usually | OIDC scopes, default is `openid email profile` |
| `AUTH_SECRET` | Yes | NextAuth secret |
| `AUTH_POST_LOGOUT_REDIRECT_URI` | Yes | Redirect target after sign-out |
| `AUTH_TRUST_HOST` | Depends | Enable only behind a trusted proxy |
| `CRON_SECRET` | Strongly recommended | Bearer secret for cron-triggered endpoints |
| `ENABLE_CRON_SCHEDULER` | Yes | Enables internal in-process cron scheduler |
| `CRON_BATCH_MATCHING` | Optional | Batch matching cron expression |
| `CRON_PROVISIONAL_CLEANUP` | Optional | Cleanup cron expression |
| `CRON_HEALTH_CHECK` | Optional | Health-check cron expression |
| `ADMIN_CACHE_TTL` | Optional | Cache TTL in seconds for admin dashboards |
| `EMAIL_HOST` | Optional | SMTP host |
| `EMAIL_PORT` | Optional | SMTP port |
| `EMAIL_SECURE` | Optional | Whether SMTP uses TLS |
| `EMAIL_USER` | Optional | SMTP username |
| `EMAIL_PASS` | Optional | SMTP password |
| `EMAIL_FROM` | Optional | Sender address |
| `SENTRY_DSN` | Optional | Server-side GlitchTip project DSN |
| `NEXT_PUBLIC_SENTRY_DSN` | Optional | Browser GlitchTip DSN, set before building the image |
| `SENTRY_ENVIRONMENT` | Optional | Server environment label, e.g. `production` or `staging` |
| `NEXT_PUBLIC_SENTRY_ENVIRONMENT` | Optional | Browser environment label, set before building the image |
| `LOG_LEVEL` | Optional | Pino level; defaults to `info` in production |

HTTP API responses include `x-request-id`; server logs use the same request ID. Cron and matching runs add `jobExecutionId`. Production logs are JSON; local development uses `pino-pretty`. Log payloads omit exception messages, request bodies, emails, tokens, and passwords. When `SENTRY_DSN` is set, selected job and matching logs also appear in GlitchTip's Logs page. Only fixed operation messages and approved correlation/diagnostic fields are forwarded; other stdout logs stay in Coolify Runtime Logs.

### Seasonal closure

Set `SEASONAL_CLOSURE_UNTIL` on the running deployment to the expected reopening time, including a timezone offset or `Z`. Keep the service running during the closure. Verify that the homepage and `/login` display the reopening time in Lisbon time and respond with `503` and `Retry-After`. API and health-check traffic continue as usual. At the configured time, page requests resume without a restart. Leave the variable empty for normal operation. If the value is invalid, public pages stay open and the service logs a warning.

### Authentication Notes

This project expects centralized authentication through AuthNEI. The current implementation uses ZITADEL underneath. If the required auth variables are missing:

- the `/login` and `/register` pages will show the app as not configured
- production startup will fail unless the app is running during build only

On successful OIDC login, the app syncs or links a local user record automatically.

## Getting Started

### 1. Install Dependencies

This repository includes a `pnpm-lock.yaml`, so `pnpm` is the intended package manager.

```bash
corepack enable
pnpm install
```

### 2. Configure the Environment

```bash
cp .env.example .env
```

Update `.env` with:

- a working MongoDB connection
- valid AuthNEI credentials
- a secure `AUTH_SECRET`
- a secure `CRON_SECRET`

Generate secrets with:

```bash
openssl rand -hex 32
```

Runtime configuration is parsed once through `src/lib/env.ts`. Production
startup fails immediately when required values are missing or malformed;
partial SMTP configuration is rejected instead of failing on first send.

### 3. Generate the Prisma Client

`postinstall` already runs Prisma generation, but you can run it explicitly:

```bash
pnpm generate
```

### 4. Validate and Deploy the Schema to MongoDB

Prisma Migrate does not support MongoDB. This project uses the supported
`db push` path, guarded by a versioned manifest under `prisma/schema-changes/`.
Every schema edit must add the next change record and update
`prisma/schema-manifest.json`.

```bash
pnpm schema:deploy
```

`pnpm schema:validate` checks the Prisma schema and rejects an unversioned
schema edit without touching a database. `pnpm sync` remains only as a compatibility
alias. Before production `pnpm schema:deploy`, take a
MongoDB backup, run `pnpm schema:audit`, and run the deployment against staging.

### 5. Seed Subjects and Classes

The seed script populates the subject and class catalog used by the app.

```bash
pnpm seed
```

Note:

- the included seed currently creates subjects and classes
- sample users and sample swap requests are present in the file but commented out

### 6. Start the Development Server

```bash
pnpm dev
```

The app will be available at [http://localhost:3000](http://localhost:3000).

## Local Development Workflow

Useful day-to-day commands:

```bash
pnpm dev
pnpm lint
pnpm typecheck
pnpm build
pnpm start
```

Prisma-related commands:

```bash
pnpm generate
pnpm schema:validate
pnpm schema:audit
pnpm schema:deploy
pnpm seed
```

Important note about scripts:

- `lint`, `typecheck`, `test`, `build`, `generate`, `schema:validate`, `schema:audit`, `schema:deploy`, and `seed` are present and wired up

## Main Application Routes

User-facing pages:

- `/` - marketing / landing page
- `/login` - centralized sign-in handoff
- `/register` - centralized registration / first-login handoff
- `/dashboard` - main user dashboard
- `/profile` - user profile
- `/matches` - match listing
- `/swap-requests` - request management
- `/privacy-policy`
- `/cookie-policy`

Key API routes:

- `/api/auth/[...nextauth]` - NextAuth handlers
- `/api/auth/configured` - auth readiness check
- `/api/subjects` - subject data; `POST`/`PATCH`/`DELETE` require an `ADMIN` session (subject codes are stored upper case)
- `/api/classes` - class data; `POST`/`PATCH`/`DELETE` require an `ADMIN` session
- `/api/swap-requests/single`
- `/api/swap-requests/bundle`
- `/api/matches`
- `/api/matches/[matchId]`
- `/api/matching` - matching stats and batch trigger
- `/api/admin/cron` - cron monitoring and controls
- `/api/health` - health endpoint

### HTTP request handling

API routes share `defineHandler`, backed by the existing `apiAccess` authorization layer. JSON-body routes return `400` for malformed JSON or invalid input; default validation failures use `{ error: string }` without exposing schema details. Domain-specific error messages and existing response contracts remain intact. Session writes always enforce same-origin checks, and admin/cron routes keep their distinct permissions and rate limits. Match actions delegate to the application lifecycle service; the admin dashboard loads statistics server-side and uses `httpClient` for its batch-processing mutation.

Browser components and hooks use the typed `httpClient` for JSON requests and shared HTTP error handling. This change requires no new environment variables or database migration. See `AGENTS.md` for wrapper/client usage and the application-layer boundary.

## Matching Engine Overview

Pure graph storage and cycle logic live in [`src/domain`](./src/domain), while [`MatchingOrchestrator`](./src/application/matchingOrchestrator.ts) adapts Prisma and notifications to that core. At a high level, it:

- reads active requests from Prisma
- groups them into graph partitions
- scores compatibility using class preferences, ordering, and timing
- attempts direct matches first
- falls back to larger cycles where possible
- stores matches and updates request state
- handles provisional expiration and upgrade flows

Operational metadata is tracked in:

- `GraphPartition`
- `CronExecution`
- `CronLock`
- `MatchNotificationDelivery`

## Scheduler and Background Jobs

The application supports an internal in-process cron scheduler.

Registered jobs:

- `batch-matching`
- `provisional-cleanup`
- `health-check`

Relevant files:

- `src/lib/startup.ts`
- `src/lib/cronInit.ts`
- `src/services/cronScheduler.ts`
- `src/services/cron/jobRegistry.ts`
- `src/services/cron/jobLock.ts`
- `src/services/cron/jobHandlers.ts`
- `src/services/cron/executionStore.ts`

Behavior:

- the app auto-initializes background services when running in production
- it also auto-initializes when `ENABLE_CRON_SCHEDULER=true`
- the scheduler uses database-backed lock records with lease renewal to prevent overlapping long-running jobs
- scaled Docker deployment assigns internal scheduling only to `app1`; `app2` and `app3` explicitly disable it

### When to Use the Internal Scheduler

Use the internal scheduler when you are self-hosting on a long-lived Node process, for example:

- Docker
- a VM
- a traditional container platform

### When Not to Use the Internal Scheduler

If you deploy on a serverless platform such as Vercel, prefer external scheduling and set:

```env
ENABLE_CRON_SCHEDULER=false
```

In that mode, trigger:

  - `PUT /api/matching`

with:

- an `Authorization: Bearer <CRON_SECRET>` header

This recommendation is based on the repo structure and deployment files: the code supports both internal scheduling and externally triggered cron execution.

## Admin and Operations

Admins have access to an advanced monitoring surface exposed through the dashboard and API.
The matching dashboard refreshes every 30 seconds while its tab is visible and refreshes when the tab becomes visible again. If cron telemetry fails, matching statistics remain available.

What the admin tooling covers:

- active request volume
- graph partition health
- execution history for cron jobs
- manual batch matching runs
- scheduler start / stop
- enable / disable per-job scheduling

Main operational endpoints:

- `/api/admin/cron`
- `/api/matching`
- `/api/health`

## Health Checks

The application exposes a health endpoint:

```text
GET /api/health
```

Base response includes:

- overall status
- timestamp
- initialization status
- database health
- response time

Detailed health data is returned when:

- the caller is an admin session, or
- the request includes a valid cron bearer secret

The Docker image also uses `/api/health` as its container health check.

## Email Notifications

Email delivery is handled through Nodemailer in `src/services/emailService.ts`.

Use SMTP configuration to enable:

- match-found notifications
- app-generated email links

If SMTP is not configured, matching can still work, but email delivery features will not.

## Docker

### GlitchTip in Coolify

Create a Coolify project named **`service:monitoring-GlitchTip`** and add a **Docker Compose Empty** Service in its production environment. Paste [`deploy/coolify/glitchtip.yml`](./deploy/coolify/glitchtip.yml) into its Compose editor. Its GlitchTip 6.2.6, PostgreSQL 18.6, and Valkey 9.1.2 images are pinned by digest so redeploys cannot silently upgrade them; review and test new versions before changing those references. Coolify's stock GlitchTip 6.0 template predates Logs support. Assign an HTTPS domain to the `glitchtip` component (internal port 8000), then set `GLITCHTIP_EMAIL_URL` to a working SMTP URL and `GLITCHTIP_FROM_EMAIL` to the alert sender. Check that Coolify generated a nonempty `SERVICE_BASE64_64_GLITCHTIP_SECRET` before deploying; its Compose reference is required because an empty signing key makes GlitchTip return HTTP 500. Keep the generated PostgreSQL credentials and GlitchTip secret in Coolify; back up the `glitchtip-postgres` and `glitchtip-uploads` volumes. The service uses GlitchTip's all-in-one web/worker process, PostgreSQL, and Valkey. Coolify stores its own Compose copy, so apply future repository changes there explicitly.

After deploying, create the first administrator from the GlitchTip container terminal with `./manage.py createsuperuser`. Public registration starts disabled. Create separate staging and production projects, add team members, and configure **Project Alerts → Create New Alert** for each project. Copy each project's DSN into the corresponding app deployment's `SENTRY_DSN` and `NEXT_PUBLIC_SENTRY_DSN`; set matching environment labels. Rebuild the app after changing `NEXT_PUBLIC_*` values. Verify an event arrives with a stack trace and `requestId` tag, then confirm an alert email arrives. After a job runs, check its fixed operation messages and `jobExecutionId` in GlitchTip's Logs page. [GlitchTip installation](https://glitchtip.com/documentation/install/), [Coolify Services](https://coolify.io/docs/services/what-is-a-service), [GlitchTip alerts](https://glitchtip.com/documentation/error-tracking/), [GlitchTip logs](https://glitchtip.com/documentation/logs/).

The SDK reports uncaught server and browser exceptions. It strips request headers, bodies, user fields, breadcrumbs, raw exception messages, and stack local variables before sending events. Stack file names and line numbers remain. Tracing stays disabled until its payloads receive the same privacy review. Existing handled failures continue to appear in application logs; verify them with the `x-request-id` header. Client stack frames can be minified until source maps are uploaded.

### Run with Docker Compose

The repository includes:

- `Dockerfile`
- `docker-compose.yaml`
- `.env.example`

Quick start:

```bash
cp .env.example .env
# edit .env with real values
docker compose up --build
```

The Docker image:

- uses Node 20 Alpine
- runs a standalone Next.js build
- exposes port `3000`
- includes Prisma files at runtime
- defines a container health check

### Scaled Self-Hosted Deployment

The repository also contains `deploy.sh`, which:

- generates a multi-instance `docker-compose.override.yml`
- configures Nginx as a reverse proxy
- scales multiple `app` instances while assigning internal scheduler ownership only to `app1`
- wires health checks and proxy headers

If you want to use that flow:

```bash
chmod +x deploy.sh
./deploy.sh
```

Review the script before running it in production, especially:

- `.env`
- Nginx settings
- Docker Compose expectations
- host ports and networking


## Data Seeding

The provided seed file creates:

- ISEP subject catalog entries
- class groups by year

It does not currently create live sample users by default because the sample user section is commented out.

Run:

```bash
pnpm seed
```

## Match contact sharing

Participants see each other’s email after everyone accepts the match. Phone numbers also require the profile sharing preference. These rules apply to the matches page and its API responses.

## Authentication Architecture

Authentication is handled by NextAuth with an AuthNEI provider. In the current implementation, that provider is backed by ZITADEL.

See the [security audit](docs/security-audit-98.md) for the reviewed route permissions, credential handling, and follow-up issues.

Key behavior:

- only AuthNEI-authenticated users are expected
- sign-in is blocked if `email_verified` is missing or false
- unverified users are guided back to AuthNEI verification once, preserving the destination; an email can identify the existing session when the profile scope is absent
- a local user is created or linked during JWT callback processing
- local session data includes:
  - local user ID
  - role
  - AuthNEI subject ID
  - normalized name and email

Important files:

- `src/auth.ts`
- `src/lib/auth-config.ts`
- `src/lib/local-user.ts`
- `src/lib/zitadel.ts`

## UI and Frontend Notes

The app uses:

- Next.js App Router
- server components for route shells and auth-gated pages
- client components for forms, dashboard interactivity, and admin tools
- Tailwind CSS and Radix primitives for UI composition

The landing page and dashboard are optimized around the student class-swap workflow, and much of the interface copy is written in Portuguese.

## Quality Checks

Before merging changes, run:

```bash
pnpm lint
pnpm typecheck
pnpm test            # or pnpm test:unit (fast, database-independent unit tests)
pnpm test:integration # runs integration tests against MongoDB replica set
pnpm build
```

`pnpm test` (and `pnpm test:unit`) runs Vitest over unit test files (`*.test.ts`/`*.spec.ts`, excluding `*.integration.test.ts`). `pnpm test:integration` runs integration tests against a real MongoDB replica set, verifying transactions, unique active request indexes, distributed locks, notification reservations, and rate limiting.

GitHub CI runs separate parallel gates for lint/typecheck/unit tests/build and a dedicated ephemeral MongoDB replica set integration test job before merge. Pull requests target `dev`; production is reached through the reviewed release flow.

### Running Integration Tests Locally with Docker

Integration tests run against an ephemeral MongoDB 7 replica set to validate transactions (`prisma.$transaction`), partial unique constraints, and atomic operations.

Thanks to the cross-platform integration runner (`tests/run-integration.mjs`), you can execute the entire workflow in a **single command** on Windows, macOS, and Linux:

```bash
pnpm test:integration
```

This single command automatically:
1. Verifies Docker is running (and provides a friendly notice if it isn't).
2. Starts the ephemeral MongoDB replica set container (`mongo-integration`) on port 27017 and initiates `rs0`.
3. Runs `pnpm schema:deploy` to apply the Prisma schema and versioned MongoDB indexes to `unclassed_integration`.
4. Executes the Vitest integration suite.
5. Stops and tears down the container automatically upon completion.

#### Useful Flags & Options:
- **Keep container running between test runs** (for fast iteration):
  ```bash
  pnpm test:integration --keep-alive
  ```
- **Skip schema deployment** (when already deployed and container is kept alive):
  ```bash
  pnpm test:integration --skip-deploy
  ```

> **Prerequisite**: Ensure the Docker service is running (`sudo systemctl start docker` on Linux, or Docker Desktop on Windows/macOS).
> **Safety Gate**: The test suite strictly validates that `DATABASE_URL` specifies a database name containing `test` or `integration`. Tests will immediately abort if pointed at an unverified or production database.

## Troubleshooting

### Auth is not configured

Symptoms:

- `/login` or `/register` shows auth is not configured
- production startup throws an auth configuration error

Check:

- `AUTH_ISSUER_URL`
- `AUTH_CLIENT_ID`
- `AUTH_CLIENT_SECRET`
- `AUTH_SECRET`

### Prisma cannot connect

Symptoms:

- health checks return database failure
- `pnpm schema:audit`, `pnpm schema:deploy`, or `pnpm seed` fails

Check:

- `DATABASE_URL`
- MongoDB network access / IP allowlist
- credentials and database name

### Scheduler is not running

Check:

- `ENABLE_CRON_SCHEDULER=true`
- application startup logs
- `/api/health` detailed response
- `/api/admin/cron` as an admin


## Development fixtures

Run Playwright and the sample match endpoint against a fresh, disposable MongoDB replica-set database named `unclassed_e2e`. Both fixture routes are available only through `pnpm dev`.

1. Install the browser with `pnpm exec playwright install chromium`.
2. Set `DATABASE_URL` to the disposable replica set and run `pnpm schema:deploy` followed by `pnpm seed`.
3. Use a shell with the local app environment loaded. Set `APP_BASE_URL` and `NEXT_PUBLIC_APP_URL` to `http://localhost:3000`, `AUTH_TRUST_HOST=true` and `ENABLE_CRON_SCHEDULER=false`. Supply test-only values for `AUTH_SECRET`, `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET`, `CRON_SECRET` and `E2E_TEST_SECRET`. The Playwright runner and dev server must receive the same `E2E_TEST_SECRET`.
4. Run `pnpm test:e2e` with ports 3000 and 3418 free. Playwright starts the dev server and the local fixture OIDC issuer with the same `AUTH_POST_LOGOUT_REDIRECT_URI`. The default return is the home URL at `PLAYWRIGHT_BASE_URL` (`http://localhost:3000/`). Use `pnpm exec playwright show-report` to inspect failures.

Playwright covers both request wizards, back navigation, request creation and tracking, reciprocal match review and acceptance, and visitor, USER and ADMIN access. The PR workflow runs Playwright separately from Vitest. The required `Lint, typecheck, test & build` check reports success only after application checks and Playwright pass.

### Real AuthNEI staging smoke

After deploying to staging, open a fresh browser session and visit `/dashboard` on the staging URL. Confirm Unclassed redirects to sign-in. Select **Continuar para o login**, verify the browser reaches the configured staging AuthNEI issuer, and complete login with a dedicated staging account with a verified email. Confirm the callback returns to the Unclassed staging origin, the dashboard loads, and reopening it still shows the signed-in account. Sign out from Unclassed and confirm that opening the dashboard redirects to sign-in again. Record the deployment revision, environment and outcome without storing credentials or session data.

## Recommended First Steps for New Contributors

1. Install dependencies with `pnpm install`.
2. Configure `.env`.
3. Validate the versioned Prisma schema with `pnpm schema:validate`; deploy it only to an authorized local database with `pnpm schema:deploy`.
4. Seed the subject and class catalog with `pnpm seed`.
5. Start the app with `pnpm dev`.
6. Verify `/api/health`.
7. Log in through the configured AuthNEI environment.

## Production Checklist

- MongoDB is reachable from the runtime environment
- a current MongoDB backup and clean `pnpm schema:audit` exist before `pnpm schema:deploy`
- All auth variables are set
- `AUTH_SECRET` and `CRON_SECRET` are strong random values
- SMTP is configured if email notifications are required
- `ENABLE_CRON_SCHEDULER` matches the deployment model
- Health checks are wired to `/api/health`
- Admin access is available for cron and matching supervision


### k6 load tests

Install the Grafana k6 binary separately and ensure `k6` is on your PATH. Use `pnpm test:k6:smoke`, `test:k6:load`, `test:k6:stress` or `test:k6:spike`. Set `K6_BASE_URL` to the intended isolated development/staging target (with seeded subjects and classes, e.g. `pnpm seed` locally). Non-loopback hosts are refused unless `K6_ALLOW_REMOTE=1` is set and the URL uses `https://`, so a mistyped or plaintext URL cannot send session cookies or load to production. Each VU has distinct USER and ADMIN sessions with isolated per-request cookie jars and `redirects: 0`; all scenarios wait 3–4 seconds per iteration to stay below the stats endpoints' 30 requests/minute limit and pace swap-request creation to at least 16 seconds per VU (sampled at `POST`) to stay below the 5 requests/minute `create` limit. Every scenario exercises authenticated reads (`/api/dashboard/stats`, `/api/swap-requests/single`, `/api/matches`, `/api/admin/cron`) plus a synthetic `POST` → read-back → `DELETE` → post-delete verification single swap-request lifecycle on a conflict- and cycle-free seeded `(subject, currentClass, preferredClass)` tuple, with per-VU recovery for lost responses/failed deletes and a teardown sweep/verification of any remaining synthetic requests. Thresholds require every check to pass, <1% failed requests, zero 5xx server errors (`server_errors`), and zero observable API integrity violations (`invariant_violations`, covering session isolation, active-request uniqueness, read-after-write visibility, deletion confirmation, and match contact/phone-opt-out privacy); deeper transactional/concurrency invariants live in `pnpm test:integration`.

For local `next dev`, set `E2E_TEST_SECRET` to match the server against the seeded `unclassed_e2e` database. Setup creates test users and cleans up partial setup failures as well as normal teardown. Failed cleanup is reported and requires inspection of that isolated test DB.

Hosted Next deployments use NODE_ENV=production, where `/api/auth/test-session` remains disabled. Instead, sign in normally to dedicated staging accounts (with no blocking `ACCEPTED` matches), then provide `K6_SESSIONS_JSON` with separate cookie strings (chunked Auth.js cookies such as `authjs.session-token.0=...; authjs.session-token.1=...` are supported and refreshed cookies returned during setup are carried into the run), for example `{"users":["__Secure-authjs.session-token=<user-session>"],"admins":["__Secure-authjs.session-token=<admin-session>"]}`. Store this as a secret of the same name on the protected `staging` GitHub Environment (required reviewers) for the manual/reusable smoke workflow, and set the environment variable `K6_STAGING_ORIGIN` (https origin); the workflow refuses any `target_url` outside that origin before the secret is exposed, serializes runs (`k6-smoke-staging`, `cancel-in-progress: false`), and needs no test-session secret. Run hosted k6 suites against an isolated staging database with email delivery disabled or routed to a test sink, serialize manual runs sharing a `K6_SESSIONS_JSON` pool, and optionally pin a dedicated synthetic subject partition via `K6_SUBJECT_CODE` (also supported as a `staging` environment variable). Refresh expired sessions before running. Treat cookies as credentials; never commit or print them. Supplied accounts are never deleted by teardown; if a hosted run is hard-killed before teardown, remove any remaining synthetic swap requests for those accounts via `DELETE /api/swap-requests/single/:id` before reusing the pool. Load/stress/spike need a session per role per maximum VU, each from a different account because the stats and create limiters key on the user ID (15 for load, configurable with `K6_MAX_VUS`, 50 for stress, and 100 for spike). Setup checks that each cookie still belongs to a different account with the expected role before scenario iterations start.

Before enabling the smoke workflow, a repository administrator must create the `staging` GitHub Environment, enable required reviewers, and configure its origin variable and session secret. The smoke workflow takes an explicit staging URL. Do not target the production service. `POST /api/admin/cron` remains excluded from all k6 scenarios.
