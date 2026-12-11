# Nexus

Nexus is a multi-tenant sales and revenue platform. This repository is a pnpm + Turborepo
monorepo holding one Next.js web application, 34 deployable TypeScript services, 15 shared
packages, and the scripts that migrate, test, gate and deploy them.

Everything in this file describes what the code in this repository does today. Where a
subsystem is partly built, it says so rather than describing the target state.

## Contents

1. [Layout](#1-layout)
2. [Prerequisites](#2-prerequisites)
3. [Run it locally](#3-run-it-locally)
4. [Run the whole stack in containers](#4-run-the-whole-stack-in-containers)
5. [Configuration](#5-configuration)
6. [How a request travels](#6-how-a-request-travels)
7. [Services](#7-services)
8. [Shared packages](#8-shared-packages)
9. [Data and migrations](#9-data-and-migrations)
10. [Tenancy and access control](#10-tenancy-and-access-control)
11. [Events](#11-events)
12. [Testing](#12-testing)
13. [CI](#13-ci)
14. [Operations](#14-operations)
15. [Documentation](#15-documentation)
16. [Contributing](#16-contributing)

## 1. Layout

```
apps/web/                 Next.js 14 App Router app: 174 pages, 233 route handlers under app/api
services/                 37 service directories, 34 of them deployed (3 decommissioned, see below)
packages/                 15 shared TypeScript packages
scripts/                  migrations, seeds, gates, backups, deploy and release tooling
infrastructure/           Postgres + pgbouncer, Kong, Caddy, Grafana/Prometheus/OTel, k8s, helm, terraform
tests/                    cross-service e2e, tenant-isolation and load suites
docs/                     architecture, security, events, migrations, runbooks, OpenAPI
docker-compose.yml        local stack: infrastructure and every deployed service
docker-compose.prod.yml   production overlay: built images, TLS, alerting, log shipping
Makefile                  task shortcuts for the commands in this README
Tiltfile                  same stack under Tilt
```

Three service directories are decommissioned and are not built or deployed:
`services/leads-service`, `services/deals-service`, `services/quotes-service`. Each carries a
`DEPRECATED.md`. Their functionality lives in `crm-service` and `finance-service`.

## 2. Prerequisites

| Requirement | Version | Why |
|---|---|---|
| Node.js | 22.22 or newer | The root `package.json` `engines` field enforces it |
| pnpm | 9.1.0 | `packageManager` in the root `package.json`; run `corepack enable` |
| Docker Engine | 24+ with Compose v2 | Local infrastructure and the full stack |
| RAM | 8 GB free | The container stack; a `next build` alone wants about 4 GB |

`.nvmrc` and `.node-version` still say 20, which the `engines` field rejects. Use 22.

## 3. Run it locally

Infrastructure runs in containers, services run on the host with `tsx watch`.

```bash
git clone <this repository>
cd nexus
corepack enable
pnpm install

# 1. Infrastructure: Postgres, pgbouncer, Redis, Kafka, Meilisearch, MinIO, ClickHouse
docker compose up -d postgres pgbouncer redis kafka zookeeper meilisearch minio clickhouse
#    (make infra starts the same set plus the OIDC provider container and the API gateway)

# 2. Generate the Prisma clients (one per service, output into node_modules/.prisma)
pnpm db:generate

# 3. Environment for the services you intend to run
cp .env.example .env                     # the full variable list, grouped by domain
cp services/crm-service/.env.example services/crm-service/.env
#    repeat for each service you run; every service loads its own .env from its own directory

# 4. Schemas
make db-migrate                          # scripts/migrate-all.sh, runs prisma migrate deploy per service
make db-seed                             # auth-service and crm-service seed data
#    or: pnpm seed                         demo dataset written through Prisma clients directly

# 5. Start everything
pnpm dev                                 # turbo dev: every package's dev script
```

The web app answers on http://localhost:3000. `pnpm --filter @nexus/web dev` starts only the
web app, and `pnpm --filter @nexus/crm-service dev` starts only one service.

Two things bite on a host-run setup:

- Postgres is published on **5433** by `docker-compose.yml`, not 5432, and pgbouncer on 6432.
  The URLs in the `.env.example` files point at 5432, which is the container's internal port.
  Use `postgresql://nexus:nexus@localhost:5433/nexus_crm` (and the other per-service databases)
  when the service runs on the host.
- A service needs two database variables. Prisma migrations read the service-specific one from
  `prisma/schema.prisma` (`CRM_DATABASE_URL`, `AUTH_DATABASE_URL`, ...). The running service
  builds its pooled connection from `DATABASE_URL` (`buildDatabaseUrl` in
  `@nexus/service-utils/db`) and refuses to start without it.

## 4. Run the whole stack in containers

```bash
make platform-up
```

`docker compose up -d` builds each service from its own Dockerfile (`services/<name>/Dockerfile`,
`apps/web/Dockerfile`) with the repository root as build context, and starts the infrastructure
with it. Published ports:

| What | URL |
|---|---|
| Web app | http://localhost:3100 |
| Kong gateway (proxy) | http://localhost:8000, admin http://localhost:8001 |
| GraphQL gateway | http://localhost:4000/graphql |
| Caddy (TLS terminator) | http://localhost, https://localhost |
| Grafana | http://localhost:3034 |
| Prometheus | http://localhost:9090 |
| Meilisearch | http://localhost:7700 |
| MinIO console | http://localhost:9001 |

`make prod` adds the production overlay (`docker-compose.prod.yml`) on top and waits for health.
`make stop` stops the stack, `make clean` removes volumes too.

## 5. Configuration

- `.env.example` at the repository root lists every variable the platform uses, grouped by
  domain: database URLs, Kafka, Redis, JWT, encryption keys, OAuth clients, ClickHouse.
- Every service also has `services/<service>/.env.example` with the variables it needs alone.
- `apps/web/.env.example` holds the web app's service URLs and public keys.

Values that must be real, not placeholders:

| Variable | Rule |
|---|---|
| `JWT_SECRET` | 32 characters or more; every service verifies tokens with it |
| `INTERNAL_SERVICE_TOKEN` | One random value shared by every service that makes or receives internal calls (`crypto.randomBytes(32).toString('hex')`) |
| `ENCRYPTION_MASTER_KEY` | 32 characters or more; without it field-level PII encryption is off |
| `MFA_ENCRYPTION_KEY` | Encrypts TOTP secrets; falls back to `JWT_SECRET` if unset |

Secrets in production come from a runtime dotenv outside the repository
(`/etc/nexus/prod.env` by default, generated by `make secrets-init`). See `docs/SECRETS.md`.

## 6. How a request travels

The browser only ever talks to the web app.

1. `apps/web/src/middleware.ts` protects every page. It checks the coarse `nexus_session`
   cookie, and attaches the bearer token from the HttpOnly `nexus_token` cookie when proxying
   `/api/*` and `/bff/*`. When the access token has expired it rotates the session server-side
   through `nexus_refresh` and attaches the fresh token to the same request.
2. The page calls either a route handler under `apps/web/src/app/api/**/route.ts` (233 of them)
   or a same-origin BFF rewrite. The rewrites are declared in `apps/web/next.config.mjs` and
   map `/bff/<domain>/*` onto `http://<service>:<port>/api/v1/*` inside the container network.
3. The service receives the request through `createService` from `@nexus/service-utils`, which
   registers helmet, CORS, cookies, JWT verification (shared secret or `AUTH_JWKS_URL`), the
   request id, the health routes, and the tenant context seeded from the **verified** token
   claim. `x-tenant-id` is never trusted for that.
4. Routes call use cases and services, which query Postgres through Prisma. Domain changes
   publish events through the outbox (section 11).

Service-to-service calls go through `@nexus/service-utils/internal-client` with the
`x-service-token` header and an explicit tenant header. The mesh secret is never sent as a
Bearer credential, and `pnpm internal:check` fails the build when it is.

## 7. Services

Ports are the defaults each service binds and the ports `docker-compose.yml` publishes.

| Service | Port | What it owns |
|---|---:|---|
| `auth-service` | 3000 | Users, roles and permissions, organisation and departments, levels, SSO, MFA, invitations, profile, data ownership, GDPR, IP restriction |
| `crm-service` | 3001 | Accounts, contacts, leads, deals, pipelines, activities, notes, meetings, tasks, dedup and merge, record sharing, record locks, quotas, forecast, field history and field permissions, saved views, recycle bin, custom fields, bulk operations |
| `finance-service` | 3002 | Products, price books, CPQ, quotes and revisions, quote templates and documents, RFQ, contracts, orders, invoices, tax and currency, commissions, discount requests, deal rooms, revenue documents, e-invoicing |
| `notification-service` | 3003 | Notifications, channel preferences, delivery webhooks |
| `metadata-service` | 3004 | Custom fields and modules, layouts, global picklist sets, validation rules, custom buttons, related lists, tags, translations, feature flags, coding configuration |
| `realtime-service` | 3005 | WebSocket rooms and presence |
| `search-service` | 3006 | Index maintenance, search queries, saved searches |
| `workflow-service` | 3007 | Automation rules, workflow builder and executions, command-center journeys, escalation rules, SLA, scoring rules, threshold alerts, dead-letter queue |
| `analytics-service` | 3008 | Pipeline, revenue, forecast and activity analytics, internal query surface |
| `comm-service` | 3009 | Mail accounts, sequences and outbox, telephony and call intelligence, message templates, outbound messaging |
| `storage-service` | 3010 | File upload and download against object storage |
| `billing-service` | 3011 | Plans, subscriptions, invoices, payments, credit notes, usage metering, payment webhooks |
| `integration-service` | 3012 | Connections, OAuth flows, webhooks, API tokens, public API, sync jobs |
| `blueprint-service` | 3013 | Playbooks, stage transitions, templates, validation |
| `approval-service` | 3014 | Approval policies, requests, escalation, internal approval API |
| `data-service` | 3015 | Import and export jobs, mapping templates, recycle views, audit |
| `document-service` | 3016 | Document generation and templates |
| `chatbot-service` | 3017 | Conversations and the state machine that hands a visitor to a person |
| `cadence-service` | 3018 | Cadences and enrollments |
| `territory-service` | 3019 | Territories and territory rules |
| `planning-service` | 3020 | Forecast entry, hierarchy, rollup and override, quotas |
| `reporting-service` | 3021 | Reports, dashboards, BI definitions, funnel, annotations, exports |
| `portal-service` | 3022 | Customer portal accounts and self-service |
| `knowledge-service` | 3023 | Knowledge articles |
| `incentive-service` | 3024 | Badges, contests, commission plans and statements |
| `campaign-service` | 3025 | Campaigns, members, metrics |
| `email-sync-service` | 3026 | Mailbox and calendar sync, sending, templates, OAuth callbacks |
| `outbox-relay` | 3027 | Reads outbox rows from every service database and publishes them to Kafka |
| `audit-consumer` | 3028 | Consumes the audit stream and writes the immutable audit trail |
| `ticket-service` | 3029 | Tickets, queues, SLA, CSAT, entitlements, article links |
| `notes-service` | 3032 | Notes as their own store |
| `activities-service` | 3043 | Tasks, meetings, activity timeline |
| `graphql-gateway` | 4000 | Federation supergraph composed from the service subgraph schemas, plus router configuration |
| `router-coprocessor` | 4001 | Depth and complexity limits for GraphQL queries before they reach the router |
| `web` | 3000 (3100 on the host) | The Next.js application and its BFF |

`registerHealthRoutes` in `@nexus/service-utils` adds `GET /health`, `GET /ready`, `GET /version` and
`GET /metrics`; 31 of the 33 service entry points call it, and `createService` exempts those paths
from rate limiting and auth. Swagger is opt-in with `ENABLE_SWAGGER=true`.

## 8. Shared packages

| Package | Purpose |
|---|---|
| `@nexus/service-utils` | The service factory, database URL and pooling helpers, tenant scoping, internal HTTP client, RBAC, route authorization, error envelope, health, Swagger, tracing, CSP/CSRF |
| `@nexus/shared-types` | Event catalog and event schemas shared by publishers and consumers |
| `@nexus/kafka` | Producer and consumer wrappers, idempotency, causation headers |
| `@nexus/outbox` | Transactional outbox: write an event in the same transaction as the row |
| `@nexus/domain-core` | Use case, result, errors, domain events, context |
| `@nexus/audit` | Audit trail helpers |
| `@nexus/security` | Field encryption, password hashing, IP restriction, data residency |
| `@nexus/validation`, `@nexus/validation-gateway` | Zod schemas for blueprints and integrations; the validation gateway that applies them |
| `@nexus/api-contract` | OpenAPI documents plus a route table checked against the routes each service registers |
| `@nexus/cache`, `@nexus/queue`, `@nexus/cqrs`, `@nexus/feature-flags` | Redis cache, job queue, command/query helpers, flag evaluation |
| `@nexus/testing` | Fastify, Prisma, Redis and Kafka test doubles |

## 9. Data and migrations

- One PostgreSQL database per service (`nexus_auth`, `nexus_crm`, `nexus_finance`, ...), created
  by `infrastructure/postgres/init.sql` on first container start, or by
  `make db:create-missing` (`scripts/create-missing-dbs.sql`).
- 33 services own a Prisma schema; 99 migrations exist across them. Prisma clients are generated
  into `node_modules/.prisma/<service>-client`.
- `make db-migrate` (`scripts/migrate-all.sh`) runs `prisma migrate deploy` for the 30 deployed
  services that own a schema. `MODE=dev make db-migrate` uses `migrate dev` instead.
- CI replays every migration chain onto an empty database (`Replay every migration chain` in the
  Tests job) so a migration that only works on an existing database fails there.
- Connection pooling goes through pgbouncer in transaction mode. `buildDatabaseUrl` in
  `@nexus/service-utils/db` sets `connection_limit`, `pool_timeout` and `pgbouncer` on the URL;
  the defaults assume a small pool, because 30+ services times two clients exhausts Postgres
  long before the default `max_connections` matters.

## 10. Tenancy and access control

Three layers, in the order they refuse a request:

1. **Token.** `createService` verifies the JWT (shared secret or `AUTH_JWKS_URL`) and seeds the
   tenant from the verified claim. `x-tenant-id` is not trusted for that.
2. **Application.** `createTenantPrismaExtension` injects `tenantId` into every query and throws
   `TenantContextError` when no tenant is in context. This is on by default.
3. **Database.** Row-level security policies exist in
   `infrastructure/postgres/migrations/`, with `USING` and `WITH CHECK` on
   `tenantId = current_setting('app.current_tenant_id', true)`, plus a non-owner `nexus_app` role.
   Services that use `createTenantScopedClient` bind that setting with `SET LOCAL` inside each
   transaction.

Row-level security is installed but not yet forced everywhere: `scripts/db/apply-rls.sh
--enforce` and `NEXUS_RLS_POSTURE` turn enforcement on, and every request path that touches
tenant data has to set `app.current_tenant_id` first. `docs/security/TENANT-ISOLATION.md` lists
which services are wired and which are not.

Authorization is permission strings checked per route (`rbac.ts` and `route-authorization.ts` in
`service-utils`), with record-level sharing on top for CRM records.

## 11. Events

- A service writes a domain event to its own outbox table in the same transaction as the data
  change (`@nexus/outbox`).
- `outbox-relay` reads those tables and publishes to Kafka topics named `nexus.<domain>.<entity>`.
- Consumers in other services subscribe through `@nexus/kafka`; the shared catalog lives in
  `packages/shared-types/src/event-catalog.ts`.
- `docs/EVENTS.md` is generated, not hand written. It currently lists 20 catalog topics, 147
  static publishers and 226 started handler registrations.
- `pnpm events:check` (`scripts/check-event-contracts.mjs --check`) fails when a published event
  has no catalog entry, a handler has no publisher, or the docs drift. `pnpm events:test` runs
  the guard's own test suite.

## 12. Testing

```bash
pnpm test                       # vitest, every project in vitest.workspace.ts
pnpm --filter @nexus/crm-service test
pnpm test:live                  # suites that need a real database (vitest.live.config.ts)
pnpm --filter @nexus/web test:e2e   # Playwright: chromium, firefox, webkit
```

`vitest.workspace.ts` is the single list of test projects: one per service and package, plus
`tenant-isolation` (needs the Postgres from the CI service container) and `e2e`
(`tests/e2e/launch-flow.e2e.test.ts`, `tests/e2e/csv-import.e2e.test.ts`), which mount real
route registrations on a Fastify instance and drive them with `app.inject`. 290 test files in
total. Infra is mocked per suite through `@nexus/testing`; a suite that needs a database is
excluded from the default run and named in `vitest.live.config.ts` instead.

Gates that are not unit tests:

| Command | What it fails on |
|---|---|
| `pnpm events:check` | Event contract drift between publishers, catalog and handlers |
| `pnpm events:test` | The contract checker itself being broken |
| `pnpm internal:check` | The mesh secret sent as a Bearer credential |
| `bash scripts/verify-tenant-isolation.sh` | A tenant-scoped table missing from the isolation check |
| `bash scripts/verify-crm-isolation.sh` | The CRM isolation gate |
| `bash scripts/db/migration-replay-gate.sh` | A migration chain that does not replay cleanly |

## 13. CI

`.github/workflows/ci.yml` runs on every push and pull request. Jobs, in order:

| Job | Depends on | What it does |
|---|---|---|
| `install` | | Frozen-lockfile install only, so a stale lockfile fails in one place |
| `quality` | `install` | Prisma clients, lint, typecheck, `events:test`, `events:check` |
| `a11y` | `install` | Accessibility lint on the web app |
| `build` | `install` | Build every package and service, upload artifacts |
| `build-web` | `install` | Build the web app, upload `.next` |
| `a11y-runtime` | `install`, `build-web` | Runs the axe spec against the built app |
| `security-scan` | `install`, `build` | Trivy scan, results to the Security tab |
| `test` | `install`, `build`, `build-web`, `security-scan` | Creates the test databases and the non-owner probe role, applies schemas and policies, runs the full test suite, the isolation verifier, the prod-script tests, the internal-call gate, and the migration replay |
| `docker` | `quality`, `test`, `build` | Builds and pushes the service images |
| `web-image` | `quality`, `test`, `build` | Builds and publishes the multi-arch web image |
| `load-test` | `docker` | k6 run against the built stack |
| `smoke-test-staging` | `docker`, `web-image` | Verifies the images exist in the registry |

Other workflows: `cold-start-gate.yml` starts the production compose from empty volumes after
CI succeeds on `main` and fails if any healthcheck never passes, `deploy.yml` runs
`scripts/prod/deploy.sh` on the production host, and `deploy-staging.yml` / `deploy-argocd.yml`
cover the other two paths.

## 14. Operations

Production work happens on the host through `make` targets that wrap `scripts/prod/`:

| Target | Script |
|---|---|
| `make preflight` | `scripts/prod/preflight.sh`, checks the host without changing it |
| `make deploy-dry-run` | Full rehearsal, no changes |
| `make deploy` | `scripts/prod/deploy.sh` for the current commit |
| `make rollback` | `scripts/rollback.sh` to the last known-good release |
| `make rollback-drill` | Proves the recorded rollback target still deploys |
| `make snapshot` / `make restore-drill` | Verified Postgres snapshot, then a restore into scratch and a count comparison |
| `make backup` / `make backup-drill` / `make backup-freshness` | Nightly encrypted backup, restore drill, staleness check |
| `make health` | Every service's `/health` |
| `make secrets-init` | Generates the runtime dotenv, printing nothing secret |
| `make migrate` | Applies pending migrations inside containers |

Read `docs/runbooks/PRODUCTION_DEPLOY.md` before the first deploy. The host needs the runtime
dotenv and a pgbouncer that knows every role the services log in as.

## 15. Documentation

| File | What is in it |
|---|---|
| `docs/architecture/CANONICAL_ARCHITECTURE.md` | Domains, engines, and which service owns what |
| `docs/security/TENANT-ISOLATION.md` | Where isolation is enforced, what is still open |
| `docs/EVENTS.md` | Generated event catalogue: topic, publisher, consumers |
| `docs/MIGRATIONS.md` | Migration rules and the replay gate |
| `docs/CICD.md` | Pipeline detail |
| `docs/SECRETS.md` | Secret handling and the runtime dotenv |
| `docs/runbooks/` | Deploy, provision, disaster recovery, failover, incident response |
| `docs/openapi/` | Exported OpenAPI documents |
| `SECURITY.md` | How to report a vulnerability |
| `PRODUCTION.md`, `SLA.md`, `GO_LIVE_CHECKLIST.md` | Production posture and launch checks |

## 16. Contributing

- Branches: `<topic>/<slug>` where topic matches the area (`nexus/`, `ci/`, `feat/`, `ops/`,
  `chore/`), for example `nexus/duplicates-check`.
- Commits: imperative subject with a scope, for example `fix(crm): the duplicate display shows
  the deal`.
- Before opening a pull request:

  ```bash
  pnpm lint
  pnpm typecheck
  pnpm test
  pnpm events:check
  pnpm internal:check
  ```

- Add a migration when the schema changes, and update the relevant `.env.example` when a new
  variable appears.
- `CODEOWNERS` routes infrastructure and CI changes to the platform, SRE and security teams.
- Do not edit `docs/EVENTS.md` by hand; regenerate it.
