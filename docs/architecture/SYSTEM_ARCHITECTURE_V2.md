# Nexus CRM — System Architecture (v2.0)

**Version:** 2.0  
**Date:** 16 December 2026  
**Status:** Authoritative Target Architecture (supersedes the 37-service microservice sprawl)  
**Companion Documents:**
1. [docs/nexus-crm-blueprint.md](../nexus-crm-blueprint.md) — Product & Commercial Blueprint v2.0
2. **This Document** — System Architecture v2.0 (Bounded Contexts, Databases, Edge, Security, Topology)
3. [docs/architecture/DOMAIN_BRAINS_V2.md](./DOMAIN_BRAINS_V2.md) — Domain Core & Deterministic Engines
4. [docs/architecture/NERVOUS_SYSTEM_V2.md](./NERVOUS_SYSTEM_V2.md) — Events, Outbox, Projections, Integrations & CI Gates

---

## 1. Architectural Mandate & Design Invariants

Nexus at `21ba2de` runs **37 service directories, 33 Prisma schemas (357 models), 36 databases in `init.sql`, and 50 active production containers (24.62 GiB RAM limits)** on a single host. That topology maximizes operational overhead while fracturing core domain ownership (`Deal`, `Quote`, `OutboxMessage` repeated across schemas).

System Architecture v2.0 enforces seven non-negotiable invariants:

1. **10 Bounded Contexts, ≤10 Databases:** Collapse 37 services into **10 modular monolith contexts** (9 active in Waves 1–2 + `agents` in Wave 3), each owning one PostgreSQL database (except `intelligence` which also reads/writes ClickHouse + Meilisearch) and zero cross-database foreign keys or direct SQL joins.
2. **Single API Surface (REST + OpenAPI 3.1):** Permanently retire `graphql-gateway`, `router-coprocessor`, and all 27 GraphQL subgraphs. Every internal route (`/api/v1/*`) and external public route (`/api/v1/ext/*`) is REST/JSON backed by Zod schemas that generate CI-diffed OpenAPI 3.1 specifications.
3. **Database-Enforced Multi-Tenancy Everywhere:** Every bounded context connects as non-owner role `nexus_app` (`NOSUPERUSER NOBYPASSRLS`) through `createTenantScopedClient`, setting `app.current_tenant_id` transaction-locally, with RLS verified in CI (`tenant-suites.yml`) and a mandatory negative control.
4. **Zero-Trust East-West Mesh (Mesh D2):** Retire static shared `INTERNAL_SERVICE_TOKEN` comparisons in favor of per-issuer Ed25519 capability tokens (`kid === iss`) verified via local JWKS cache.
5. **Single-Host Operability + Clean Scale-Out:** A 50-seat self-hosted deployment must boot cleanly on **one 8 GiB / 4 vCPU VPC host** (≤16 total containers) using managed or local Postgres, while scaling horizontally onto Kubernetes/managed data services without rewriting application code.
6. **English-First Runtime, i18n-Ready Boundaries:** Launch English-first with clean i18n key boundaries and logical CSS so Wave 4 Arabic/RTL activates without schema or API breakage.
7. **Deterministic Core, Reversible AI Boundary:** No LLM or AI model ever touches a database directly. `agents` invokes bounded-context REST/use-case contracts with the caller's RBAC/RLS identity and autonomy caps.

---

## 2. Target Topology Diagram

```mermaid
flowchart TB
  subgraph External["External Clients & Channels"]
    Browser["Web App (Next.js 15)"]
    Mobile["Mobile App (Wave 3)"]
    WA["WhatsApp Cloud API (WABA)"]
    Partners["Public API / Webhooks / ERP"]
  end

  subgraph Edge["Single Edge Tier"]
    Caddy["Caddy 2 (Auto-TLS, HSTS, /internal Block)"]
    Gateway["API Edge / Rate Limiter (Per-Token Redis, OAuth2 / JWT / nx_live_)"]
  end

  subgraph Contexts["10 Bounded Contexts (Fastify 5 + REST/OpenAPI 3.1 + @nexus/domain-core)"]
    Identity["1. identity (auth, roles, SSO, API keys, metering)"]
    Platform["2. platform (metadata, rollups, layouts, sandbox, audit)"]
    Customer["3. customer (accounts, contacts, activities, notes, dedupe)"]
    Revenue["4. revenue (leads, deals, CPQ, credit, LegalEntity, ZATCA/ETA/FTA, invoices, commissions)"]
    Automation["5. automation (workflows, approvals, blueprints, cadences, territories)"]
    Engagement["6. engagement (WhatsApp WABA, email sync, inbox, notifications, realtime)"]
    Intelligence["7. intelligence (analytics, reports, forecasts, search, CSV import/export)"]
    Service["8. service (tickets, SLA, KB, customer portal, deal rooms)"]
    Content["9. content (PDF docs, S3 storage, e-sign, public API, ERP sync, webhooks)"]
    Agents["10. agents [Wave 3] (VPC LLM gateway, PII proxy, autonomy, undo log)"]
  end

  subgraph Nervous["Event & State Infrastructure"]
    PgBouncer["PgBouncer (Transaction Pool)"]
    PG[("PostgreSQL 16 (<=10 DBs, RLS Enforced)")]
    Kafka["Kafka / Redpanda + Outbox Relay"]
    Redis[("Redis 7 (Cache, Queues, Rate Limits, Realtime)")]
    CH[("ClickHouse (Analytics Projections)")]
    Meili[("Meilisearch (Standard + Custom Object Index)")]
    S3[("Object Storage (MinIO / S3)")]
  end

  Browser & Mobile & Partners --> Caddy --> Gateway
  WA --> Caddy --> Engagement
  Gateway --> Identity & Platform & Customer & Revenue & Automation & Engagement & Intelligence & Service & Content & Agents
  Agents -.->|RBAC/RLS Tool Calls| Customer & Revenue & Engagement & Intelligence & Platform
  Contexts --> PgBouncer --> PG
  Contexts --> Redis
  PG -->|Outbox| Kafka --> Contexts
  Intelligence --> CH & Meili
  Content --> S3
```

---

## 3. Exact Service Consolidation Matrix (37 → 10 Contexts)

Every existing directory in `services/` is accounted for below. No orphan services or ambiguous owners remain.

| Target Context | Target Port | Target DB | Absorbs Existing Services | Retired / Deleted | Primary Aggregates Owned |
|---|---:|---|---|---|---|
| **1. `identity`** | `4001` | `nexus_identity` | `auth-service` + `@nexus/security` + metering from `billing-service` | — | `Tenant`, `User`, `Session`, `Role`, `Permission`, `SsoConfiguration`, `MfaConfiguration`, `ApiKey`, `IpRestriction`, `TenantEntitlement`, `UsageCounter` |
| **2. `platform`** | `4002` | `nexus_platform` | `metadata-service`, `audit-consumer`, `@nexus/feature-flags` | `graphql-gateway`, `router-coprocessor` | `CustomModule`, `CustomField`, `RollupField`, `PageLayout`, `ValidationRule`, `Environment`, `MetadataPromotion`, `SetupAuditEntry`, `FieldPermission`, `SharingPolicy`, `AuditLog` |
| **3. `customer`** | `4003` | `nexus_customer` | `crm-service` *(accounts, contacts, buying committees)*, `activities-service`, `notes-service` | `accounts-service` *(already deleted; purge Helm/K8s/init.sql)*, `contacts-service` *(purge Helm/K8s/init.sql)* | `Account`, `Contact`, `AccountHierarchy`, `BuyingCommitteeMember`, `Activity`, `Note`, `DuplicateCandidate`, `ConsentRecord` |
| **4. `revenue`** | `4004` | `nexus_revenue` | `crm-service` *(leads, deals, pipelines, deal rooms)*, `finance-service`, `incentive-service`, `billing-service` *(subscription engine)* | `leads-service`, `deals-service`, `quotes-service` *(delete dirs + DBs)* | `Lead`, `Deal`, `Pipeline`, `Stage`, `LegalEntity`, `Product`, `PriceBook`, `Rfq`, `Quote`, `QuoteRevision`, `DiscountRequest`, `MarginRule`, `CreditHold`, `Contract`, `Subscription`, `SalesOrder`, `PaymentSchedule`, `Milestone`, `Invoice`, `CreditNote`, `Payment`, `PdcInstrument`, `TaxComplianceSubmission`, `CommissionPlan`, `CommissionRecord` |
| **5. `automation`** | `4005` | `nexus_automation` | `workflow-service`, `approval-service`, `blueprint-service`, `cadence-service`, `territory-service`, `campaign-service` | — | `Workflow`, `WorkflowVersion`, `WorkflowExecution`, `ApprovalPolicy`, `ApprovalRequest`, `Blueprint`, `BlueprintState`, `Cadence`, `Territory`, `AssignmentRule`, `Campaign` |
| **6. `engagement`** | `4006` | `nexus_engagement` | `comm-service`, `email-sync-service`, `notification-service`, `realtime-service`, `chatbot-service` | — | `WabaAccount`, `WhatsAppThread`, `WhatsAppMessage`, `WhatsAppTemplate`, `WhatsAppConsent`, `EmailConnection`, `EmailThread`, `Notification`, `NotificationPreference`, `ChatBotFlow` |
| **7. `intelligence`** | `4007` | `nexus_intelligence` | `analytics-service`, `reporting-service`, `planning-service`, `search-service`, `data-service` | — | `SavedReport`, `Dashboard`, `PipelineSnapshot`, `Quota`, `ForecastSubmission`, `ForecastOverride`, `ImportJob`, `ExportJob`, `RetentionPolicy` + ClickHouse tables + Meilisearch indexes |
| **8. `service`** | `4008` | `nexus_service` | `ticket-service`, `knowledge-service`, `portal-service` | — | `Ticket`, `SlaPolicy`, `SlaBreach`, `KbArticle`, `CsatSurvey`, `PortalToken`, `DealRoomLink` |
| **9. `content`** | `4009` | `nexus_content` | `document-service`, `storage-service`, `integration-service` | — | `Document`, `DocumentTemplate`, `StorageObject`, `ESignEnvelope`, `OAuthConnection`, `ErpConnector`, `ErpSyncJob`, `WebhookSubscription`, `WebhookDelivery`, `PublicApiClient` |
| **10. `agents`** *(Wave 3)* | `4010` | `nexus_agents` | *(New bounded context)* | — | `AgentPolicy`, `LlmProviderConfig`, `AgentSession`, `AgentActionLog`, `AgentApprovalTask`, `UndoSnapshot` |

### Consolidation & Strangler Execution Rules (Wave 1)
To consolidate without downtime or breaking existing tests:
1. **One context per PR series** — never merge two contexts in the same PR.
2. **Modular internal layout** inside each context:
   ```text
   services/<context>/
     prisma/schema.prisma          # Single schema + single OutboxMessage + ProcessedEvent
     src/
       modules/<sub-domain>/       # routes.ts (controller only), use-cases/, repo.ts, schemas.ts
       engines/                    # context-local deterministic engine adapters
       consumers/                  # Kafka event consumers (idempotent via ProcessedEvent)
       workers/                    # Scheduled jobs (tenant-walked via nexus_active_tenants)
       openapi.ts                  # Route-generated OpenAPI 3.1 export
   ```
3. **Compatibility proxies during transition:** Keep legacy URL paths (`/api/v1/finance/*`, `/api/v1/crm/*`, etc.) routed inside the edge gateway to the consolidated context for one release cycle, then remove compatibility routes after E2E and contract tests prove zero callers remain.
4. **Database merge procedure:** Generate a deterministic merge migration for each target context DB, verify `scripts/db/migration-replay-gate.sh` passes from an empty DB with 0 allowlist entries, and run `tenant-suites.yml` on the consolidated DB before deleting absorbed service directories.

---

## 4. API & Edge Architecture (REST-First, GraphQL Retired)

### 4.1 GraphQL Retirement Plan
- **Delete:** `services/graphql-gateway/`, `services/router-coprocessor/`, and all `src/graphql/` folders across services (removing 15 unguarded GraphQL surfaces, `workflow-service`'s unverified JWT decode, and stale `supergraph.yaml` routes).
- **Replace:** All UI calls go through Next.js 15 BFF routes → Edge Gateway → Context REST endpoints.

### 4.2 Two Clean REST Surfaces
| Surface | Prefix | Auth Mechanism | Rate Limiting | Contract Gate |
|---|---|---|---|---|
| **Internal App / BFF API** | `/api/v1/<context>/*` | Short-lived User JWT (verified at edge + context) + CSRF cookie on browser mutations | Per-tenant + per-user Redis sliding window | Generated OpenAPI 3.1 committed under `contracts/openapi/internal/` |
| **External Public API** | `/api/v1/ext/v1/*` | Scoped `nx_live_` API keys (SHA-256 hash, constant-time verify) OR OAuth2 Bearer tokens (auth-code / client-credentials) | **Per-token Redis sliding window** (`keyGenerator = tokenId`, never shared IP) | Generated OpenAPI 3.1 under `contracts/openapi/public/v1.yaml`, CI-diffed to block breaking changes |
| **Internal Mesh Endpoints** | `/internal/*` | **Blocked at Caddy edge (HTTP 404)**; reachable only on private Docker/K8s network with **Mesh D2 Ed25519 JWT (`kid === iss`)** | Circuit breaker + deadline | Never exposed in public OpenAPI |

### 4.3 Public API Object Coverage Target (`/api/v1/ext/v1/*`)
Expand from 12 finance-only handlers to full CRM + Revenue coverage:
- **Resources:** `accounts`, `contacts`, `leads`, `deals`, `activities`, `notes`, `tickets`, `products`, `quotes`, `orders`, `invoices`, `payments`, `custom-objects/:apiName`, `reports`, `webhooks`, `whoami`.
- **Standards:** Cursor-based pagination (`cursor`, `limit <= 200`), `Idempotency-Key` header on all `POST`/`PUT` writes, explicit scope enforcement (`crm:contacts:read`, `revenue:quotes:write`, etc.), real execution on `/quotes/:id/send` and `/invoices/:id/capture` (removing current 202 no-op stubs), and version deprecation headers (`Sunset`, `Deprecation`).

---

## 5. Data, Storage & Pool Architecture

### 5.1 PostgreSQL 16 + PgBouncer Math (Why 10 Contexts Fixes the Pool Cliff)
At `21ba2de`, 27+ services × 5 Prisma connections contend behind PgBouncer `max_db_connections = 8` per database across 30+ databases. Consolidating to **10 contexts / 10 databases**:
- Reduces total idle connections by **>65%** and cuts Postgres shared-memory pressure dramatically.
- **Standardized Prisma Scoped Client Pool Settings** (in `packages/service-utils/src/tenant-scope.ts`):
  - `pool_mode = transaction` on PgBouncer with `default_pool_size = 10`, `max_db_connections = 15` per active context DB (`revenue`, `customer`, `platform`, `engagement` get `15`; lighter contexts get `8`).
  - Explicit interactive-transaction `maxWait: 10_000` ms and `timeout: 15_000` ms (eliminating the 2s `P2028` pool cliff measured in `ULTIMATE-GOALS.md`).
  - **Composite `(tenantId, ...)` indexes required on every list/filter endpoint** so `COUNT(*)` and paginated queries stay `<50ms` at 1M+ rows.

### 5.2 Multi-Tenancy Isolation Model (Zero-Trust RLS)
Every PostgreSQL database enforces four mandatory rules:
1. **Role separation:** `nexus_owner` runs migrations only; `nexus_app` (`NOSUPERUSER NOBYPASSRLS`) serves all runtime traffic; `nexus_relay` reads `OutboxMessage` only. Zero runtime services ever hold owner credentials.
2. **Table coverage:**
   - All tenant-owned tables carry `tenantId UUID NOT NULL` with RLS enabled **inside the service's own Prisma migrations** (fixing `auth-service`'s current reliance on external `apply-rls.sh`).
   - Child tables without `tenantId` either backfill `tenantId NOT NULL` or enforce a parent-inherited `EXISTS (...)` policy guarded by a catalog test.
   - Public token routes (`portal`, `deal-room`, `csat`, `booking`, `whatsapp status`) use transaction-local pinned lookup predicates (`token = NULLIF(current_setting('app.<surface>_token', true), '')`) with negative-control tests proving policy removal breaks access.
3. **Background workers & timers:** All cross-tenant pollers enumerate tenants strictly via `SECURITY DEFINER` `nexus_active_tenants()` and execute every unit of work inside `runInTenantScope({ tenantId })`.
4. **ClickHouse & Meilisearch isolation:**
   - ClickHouse queries must go through a single typed query builder in `intelligence` that **injects and asserts a non-empty `tenant_id = {tenantId:UUID}` parameter** (refusing raw string SQL without a verified tenant filter).
   - Meilisearch uses tenant-scoped filter tokens (`tenantId = <id>`) on every standard and custom-module index query.

---

## 6. Deployment Topology & Operational Footprint

### 6.1 Target Self-Hosted Single-Host Profile (50–250 Seats)
Down from **50 containers / 24.62 GiB limits** → **≤18 containers / ≤8 GiB RAM baseline** on a single 4 vCPU / 8–16 GiB Linux VPS (or customer VPC VM):
- **Edge & UI (2):** `caddy` (Auto-TLS + HSTS), `web` (Next.js 15 standalone).
- **Bounded Contexts (9 in Waves 1–2, 10 in Wave 3):** `identity`, `platform`, `customer`, `revenue`, `automation`, `engagement`, `intelligence`, `service`, `content` *(+ `agents` in Wave 3; optionally packed as a single multi-context modular binary for ultra-small <25-seat deployments)*.
- **Data & Messaging (6–7):** `postgres` (or Managed Postgres) + `pgbouncer`, `redis`, `redpanda` (replaces heavy Zookeeper + JVM Kafka, saving ~2 GiB RAM), `clickhouse` (optional profile for large tenants; Postgres read models cover small tenants), `meilisearch`, `minio` (or S3).
- **Retire from default single-host stack:** Heavy JVM `opensearch` (2 GiB) and redundant `zookeeper` + `keycloak` (since `identity` already handles JWT/SAML/OIDC/MFA natively!). Ship lightweight Prometheus + Loki/Promtail or OTLP export to customer's existing observability stack.

### 6.2 Scale-Out Enterprise Profile (250–2,000+ Seats / HA)
Identical container images deployed via consolidated Helm chart (10 charts instead of 31, zero phantom `nexus-accounts`/`nexus-contacts` charts) onto EKS/AKS/GKE/bare-metal K8s with managed Postgres, managed Redis, managed S3, and regional data-residency pinning (e.g., `me-central-1` UAE, `me-south-1` Bahrain/KSA, `eu-central-1` Frankfurt).

### 6.3 Upgrade, Backup & Disaster Recovery Guarantees
- **One-command deploy & rollback:** `scripts/prod/deploy.sh` with pre-deploy backup, idempotent `migrate.sh`, `verify-rls-posture.sh`, `health-gate.sh` (with `automation`/blueprint hard check using `127.0.0.1`), `tenant-smoke.sh` (Claim 1 & Claim 2 verdicts), and automatic `rollback-tree.sh` on failure.
- **Verified restore drill:** `scripts/db/pg-restore-drill.sh` + `app-connect-probe.sh` run monthly on real backup artifacts, proving `nexus_app` can connect and read tenant rows with RLS active.
- **Customisation-safe upgrades:** Because tenant custom modules, fields, rollups, layouts, validation rules, and tax entity configs live strictly as versioned data inside `platform` and `revenue` schemas (never code forks), version upgrades run an automated **Metadata Compatibility Check** prior to traffic cutover.

---

## 7. Security & Supply-Chain Hardening Standards (Wave 0 Mandatory)

1. **Runtime upgrades:** Next.js `14.2.5 → 15.x` and Fastify `4.x → 5.x` to close both launch-blocking CVEs in `docs/SECURITY-EXCEPTIONS.md`.
2. **Blocking CI security gates:** Wire `pnpm audit --prod` (or Trivy `exit-code: '1'` with documented CVE allowlist), `scripts/check-internal-token-compare.mjs`, and `scripts/ci/check-tenant-suite-coverage.mjs` as required PR checks.
3. **Secrets & Repo Hygiene:** Root `LICENSE` added (or repo set private), `.sops.yaml` configured with real age public keys, zero production IPs in scripts, and all 43+ historical prompt/docx files moved to `docs/history/`.
4. **Upgrade Path to Wave 3 Private AI:** `agents` enforces a network-level egress policy when `VPC_ONLY_AI=true` (allowing traffic only to the tenant's configured internal vLLM/Ollama endpoint and blocking public LLM domains).
