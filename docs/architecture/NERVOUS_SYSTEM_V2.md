# Nexus CRM — Wiring & Nervous System Specification (v2.0)

**Version:** 2.0  
**Date:** 16 December 2026  
**Scope:** Transactional Outbox, Closed Event Contract Registry, Read-Model Projections, WhatsApp WABA State Machine, MENA ERP Bi-Directional Sync, Mesh D2 Zero-Trust Auth, Frontend BFF Wiring Rules, and CI Enforcement Gates.  
**Companion Documents:** [Blueprint v2.0](../nexus-crm-blueprint.md) | [System Architecture v2.0](./SYSTEM_ARCHITECTURE_V2.md) | [Domain Brains v2.0](./DOMAIN_BRAINS_V2.md)

---

## 1. Nervous System Design Principles

If the 10 bounded contexts are the body and the 12+1 engines are the brains, the **Nervous System** is what guarantees that **one business action produces one consistent truth everywhere**: one event, one workflow run, one timeline entry, one notification, one analytics projection, one search index update, and one ERP sync—with zero silent failures and zero cross-tenant leakage.

Five non-negotiable wiring laws govern the entire platform:
1. **Transactional Outbox Only:** No service publishes directly to Kafka during a request. Domain writes and `OutboxMessage` inserts commit in the same tenant-scoped PostgreSQL transaction.
2. **Idempotent Consumers Everywhere:** Every Kafka consumer deduplicates via a per-context `ProcessedEvent (consumerName, eventId)` unique key inside its write transaction. Replaying any topic 10× produces zero duplicate timeline entries, notifications, invoices, or analytics rows.
3. **Closed, Validated Event Contracts:** Every produced and consumed event is declared in a single `contracts/events/` registry with versioned Zod schemas. Zero un-typed `z.array(z.string())` webhook subscriptions; zero silent drift (burn down all 167 allowlisted gaps in `scripts/event-contract-allowlist.json` to `0`).
4. **Loud Degradation, Never Silent Zeros:** A failed upstream call, unimplemented connector, or unavailable analytics query must return an explicit degraded/error status with a named reason—never an empty `[]` or `$0` that looks healthy.
5. **Zero-Trust East-West Mesh (D2):** Every internal service-to-service call carries a short-lived Ed25519 capability token signed by the calling context's own key (`kid === iss`), verified locally against cached JWKS—eliminating static shared-secret comparisons.

---

## 2. Transactional Outbox & Canonical Event Envelope

### 2.1 Canonical Event Envelope (`contracts/events/envelope.ts`)
Every event crossing Kafka or outbound webhooks conforms to one envelope:

```ts
export interface NexusEventEnvelope<TPayload = unknown> {
  eventId: string;                 // UUIDv7 (idempotency key)
  eventType: NexusEventType;       // Closed enum, e.g. 'revenue.quote.approved.v1'
  schemaVersion: number;           // Monotonic integer
  occurredAt: string;              // ISO-8601 UTC
  tenantId: string;                // Mandatory tenant scope
  legalEntityId?: string;          // Present on commercial/tax events
  producer: BoundedContextName;    // e.g. 'revenue'
  aggregateType: string;           // e.g. 'Quote'
  aggregateId: string;             // Primary entity UUID
  actorId: string;
  actorType: 'USER' | 'API_KEY' | 'SYSTEM_WORKER' | 'AGENT' | 'PUBLIC_TOKEN';
  correlationId: string;
  causationId?: string;            // Upstream eventId that triggered this event
  payload: TPayload;
}
```

### 2.2 Outbox Relay & DLQ Mechanics
- **Relay Role:** `outbox-relay` connects with dedicated `nexus_relay` privileges (read/mark-published on `OutboxMessage` tables only across the 10 context DBs; zero access to business tables).
- **Refuse Detached Outbox Writes:** Enforced by `@nexus/outbox` — attempting to write an outbox row outside an active Prisma transaction throws at runtime.
- **Retry & DLQ:** Consumers retry transient errors with exponential backoff (5 attempts) before routing to `<topic>.dlq` with error class, stack summary, and `eventId`. Operator replay (`scripts/monitor-dlq.ts`) re-injects safely thanks to `ProcessedEvent` idempotency.

---

## 3. Canonical Closed Event Catalog (Across 10 Contexts)

The public webhook subscription validator (`packages/validation/src/integration.schema.ts`) and `scripts/check-event-contracts.mjs` both import directly from this closed registry (replacing `events: z.array(z.string().min(1))`):

| Context | Topic | Canonical Events (v1) | Primary Consumers |
|---|---|---|---|
| **`identity`** | `nexus.identity.v1` | `user.invited`, `user.role_changed`, `api_key.rotated`, `entitlement.limit_reached`, `gdpr.erasure_requested`, `gdpr.erasure_completed` | `platform` (audit), `engagement` (notify), all contexts (GDPR) |
| **`platform`** | `nexus.platform.v1` | `custom_module.published`, `custom_record.created`, `custom_record.updated`, `custom_record.deleted`, `custom_button.workflow_triggered`, `metadata.promoted`, `metadata.reverted` | `intelligence` (search/reports), `automation` (workflows), `customer` (rollups) |
| **`customer`** | `nexus.customer.v1` | `account.created`, `account.updated`, `account.merged`, `contact.created`, `contact.updated`, `activity.logged`, `note.created` | `intelligence` (CH/search), `revenue` (credit profile sync), `automation` |
| **`revenue`** | `nexus.revenue.v1` | `lead.created`, `lead.converted`, `deal.created`, `deal.stage_changed`, `deal.assigned`, `deal.at_risk`, `deal.won`, `deal.lost`, `rfq.created`, `quote.created`, `quote.sent`, `quote.approved`, `quote.rejected`, `quote.expired`, `credit_hold.opened`, `credit_hold.resolved`, `order.created`, `milestone.due`, `invoice.issued`, `invoice.cleared`, `invoice.clearance_failed`, `payment.received`, `pdc.bounced`, `contract.renewing`, `commission.calculated`, `commission.clawed_back` | `automation` (workflows/approvals), `engagement` (WhatsApp/notify/timeline), `intelligence` (CH/forecast/search), `content` (ERP sync/webhooks), `platform` (rollups/audit) |
| **`automation`** | `nexus.automation.v1` | `workflow.started`, `workflow.completed`, `workflow.failed`, `approval.requested`, `approval.approved`, `approval.rejected`, `sla.breached` | `revenue` (resume quote/credit hold), `platform` (resume promotion), `agents` (resume agent task), `engagement` (notify) |
| **`engagement`** | `nexus.engagement.v1` | `whatsapp.inbound_received`, `whatsapp.quote_action_received`, `whatsapp.window_expiring`, `whatsapp.voice_note_received`, `email.synced`, `notification.dispatched` | `revenue` (quote approve/reject), `customer` (timeline), `agents` (Wave 3 voice-note & quote agent) |
| **`service`** | `nexus.service.v1` | `ticket.created`, `ticket.resolved`, `csat.submitted`, `portal.quote_viewed`, `deal_room.viewed` | `engagement` (notify), `intelligence` (CH/search), `automation` |
| **`content`** | `nexus.content.v1` | `document.generated`, `esign.completed`, `erp.invoice_synced`, `erp.ar_balance_synced`, `erp.sync_failed`, `webhook.dead_lettered` | `revenue` (update AR credit profile & cash-collected commissions), `engagement` (notify) |
| **`agents`** *(Wave 3)* | `nexus.agents.v1` | `agent.action_proposed`, `agent.action_executed`, `agent.action_undone`, `agent.policy_blocked` | `platform` (audit), `automation` (approvals), `engagement` (notify) |

### Event Contract Burndown Target
- **Today (`21ba2de`):** `167` pre-existing findings suppressed in `scripts/event-contract-allowlist.json` (`49` unconsumed, `78` unpublished, `6` unknownTopic, `34` unsupported).
- **Wave 1 Exit Gate:** Consolidation eliminates cross-fragmentation phantom events; remaining legitimate events are wired or explicitly removed until `event-contract-allowlist.json` hits **`0` entries**.

---

## 4. End-to-End Revenue & WhatsApp Wiring (The Flagship Flow)

### 4.1 WhatsApp Business Operational State Machine (`engagement`)
Every WhatsApp conversation tracks its live Meta Business compliance state:

```mermaid
stateDiagram-v2
  [*] --> NoConsent
  NoConsent --> TemplateOnly : Opt-In Recorded
  TemplateOnly --> SessionOpen24h : Inbound Customer Message (Reset 24h Timer)
  SessionOpen24h --> SessionOpen24h : Inbound Customer Message (Reset 24h Timer)
  SessionOpen24h --> TemplateOnly : 24h Window Expires
  SessionOpen24h --> OptedOut : STOP / Opt-Out Keyword
  TemplateOnly --> OptedOut : Opt-Out Recorded
  OptedOut --> TemplateOnly : Explicit Re-Opt-In
```

- **Hard Guard:** Attempting to send free-form text while in `TemplateOnly` is rejected before calling Meta Graph API; UI automatically surfaces the **Meta-Approved HSM Template Picker** with variable preview.
- **Per-Tenant WABA Routing:** Inbound webhooks validate `X-Hub-Signature-256` fail-closed against per-tenant WABA app secrets, resolve `tenantId` from `WabaAccount.phoneNumberId` (explicitly documented global routing table excluded from tenant RLS), canonicalize sender phone to **E.164**, and execute all downstream reads/writes inside `runInTenantScope({ tenantId })`.

### 4.2 End-to-End WhatsApp Quote → Auditable Approve → Pay → E-Invoice → ERP Flow

```mermaid
sequenceDiagram
  autonumber
  participant Rep as Sales Rep (Web/Mobile)
  participant Rev as revenue (CPQ/Credit/Tax)
  participant App as automation (Approval)
  participant Eng as engagement (WhatsApp WABA)
  participant Buyer as Customer (WhatsApp)
  participant Pay as Payment Gateway (Moyasar/Tap)
  participant Tax as TaxComplianceAdapter (ZATCA/ETA/FTA)
  participant ERP as content (ERP Sync: Odoo/Qoyod/Daftra)

  Rep->>Rev: Price & Submit Quote (Engine 4 Margin + Engine 5 Credit Check)
  alt Discount > Threshold OR Margin < Floor
    Rev->>App: Request Discount/Margin Approval
    App-->>Rev: approval.approved (immutable approver + reason)
  end
  Rep->>Eng: Send Quote via WhatsApp (Template + PDF + Interactive Approve/Reject)
  Eng->>Buyer: Meta WABA Message (PDF + Approve / Request Changes buttons)
  Buyer->>Eng: Clicks "Approve Quote" (+ optional OTP for high-value PO)
  Eng->>Rev: ApproveQuoteViaWhatsAppUseCase (sender E.164 + quoteHash + timestamp + OTP)
  Rev->>Rev: Credit Hold Check → Convert Quote to Order → Issue Milestone #1 Invoice
  Rev->>Tax: clearInvoice() via LegalEntity's TaxComplianceAdapter
  Tax-->>Rev: Cleared UUID + Phase 2 TLV QR / ETA Submission ID
  Rev->>Pay: Create Payment Link (or generate Wire Proof / PDC Instructions)
  Rev-->>Eng: Emit invoice.issued + paymentLink
  Eng->>Buyer: Send Cleared Invoice PDF + Payment Link in Same WhatsApp Thread
  Buyer->>Pay: Pays via Mada / Apple Pay / Card (or uploads Wire Receipt)
  Pay->>Rev: Verified Webhook → Reconcile Payment → Mark Invoice PAID
  Rev-->>ERP: Outbox invoice.cleared + payment.received → Sync to Odoo / Qoyod / Daftra
```

---

## 5. MENA & Mid-Market ERP Bi-Directional Sync Wiring (`content`)

### 5.1 Loud Connector Contract (Fixes Silent-Zero `sync.service.ts`)
Every connector in `services/content` (absorbing `integration-service`) must implement a typed `ConnectorDriver`. **No fallback `else` branch returning `0 records / COMPLETED` is permitted.** Any unsupported connector or unimplemented sync type throws `CONNECTOR_NOT_IMPLEMENTED`, marks the job `FAILED` with an actionable error message, and surfaces a red badge in the Integrations Health Dashboard.

### 5.2 `ErpAdapter` Bi-Directional Sync Specification
Target Wave 2 adapters (in priority order): **Odoo (JSON-RPC/REST)**, **Qoyod**, **Daftra**, **Wafeq**, **Zoho Books**, **SAP Business One (Service Layer)**, **Microsoft Dynamics 365 Business Central**.

| Sync Direction | Trigger | Payload & Mapping | Idempotency & Conflict Policy |
|---|---|---|---|
| **Outbound: Customer** | `account.created` / `quote.approved` | Account + `LegalEntity` tax ID (`VAT/TRN`), billing address, credit terms | Keyed on `(tenantId, legalEntityId, erpProvider, externalCustomerId)` |
| **Outbound: Invoice & Credit Note** | `invoice.cleared` *(only after ZATCA/ETA clearance when required)* | Header, line items, VAT, WHT, ZATCA/ETA UUID, PDF attachment | Keyed on `invoiceNumber` + `idempotencyKey`; retries with backoff; alerts on 4xx mapping errors |
| **Inbound: Payment Settlements** | Scheduled tenant-walked poller (every 15m) + ERP webhooks | Bank transfers, cleared cheques, partial payments | Updates `revenue` invoice paid balance + triggers **cash-collected commission eligibility** |
| **Inbound: Customer AR Aging Snapshot** | Hourly tenant-walked poller | `externalOpenArBalance`, `oldestOpenInvoiceDate`, `overdueAmount` | Writes directly to `AccountCreditProfile` in `revenue` so **Engine 5 Credit Holds** enforce live accounting reality |

---

## 6. Read-Model Projections & Intelligence Wiring (`intelligence`)

1. **ClickHouse Projections (Tenant-Guarded):**
   - Retain and expand projections (`deals`, `contacts`, `activities`, `pipeline_velocity`, `quotes`, `invoices`, `contracts`, `payments`, `credit_holds`, `forecast_submissions`).
   - Every ingestion handler asserts non-empty `tenant_id` and `aggregate_id` (extending the `requireDealId` invariant to all 10 tables).
   - Every ClickHouse read goes through `ClickHouseTenantClient` which **requires `tenantId` in the method signature** and binds `{tenantId:UUID}` as a mandatory query parameter.
2. **Meilisearch Dynamic Standard + Custom-Object Indexing:**
   - Consumes both standard CRM/Revenue events and `platform`'s `custom_record.created/updated/deleted` events.
   - Global Search (`apps/web/src/components/search/global-search.tsx`) queries a unified tenant-filtered multi-index endpoint returning **standard objects AND active custom modules**.
3. **Executive Dashboard & Forecast Wiring (Fixes Current Trust Defects):**
   - **Ban client-side KPI aggregation:** Replace `useDeals({ limit: 100 })` and synthetic `revenue * 1.05` targets in `apps/web/src/app/(dashboard)/page.tsx` with a dedicated `GET /api/v1/intelligence/executive-summary` endpoint returning real Postgres/ClickHouse aggregates, real `Quota` targets from `planning`, drill-down filter descriptors for every card, and an explicit `{ degraded: boolean, reason?: string }` envelope.
   - **Forecast Hierarchy Internal Leg:** Replace `forecast-hierarchy.service.ts`'s user-JWT call to `/api/v1/analytics/revenue/by-rep` with a Mesh-D2-authenticated `/internal/analytics/revenue/by-rep` endpoint; surface degraded error banners instead of silent `0.00` actuals.
   - **Forecast Submission UI:** Wire existing `/api/forecast/submit`, `/api/forecast/history`, `/api/forecast/team`, and `/api/forecast/deals` routes into `/forecast` so manager reviews and rep submissions are auditable end-to-end.
4. **Realtime WebSocket Wiring:**
   - Preserves `scripts/check-realtime-rooms.mjs` invariant: every socket join and emit is strictly prefixed `tenant:<tenantId>:...` derived from verified JWT claims.

---

## 7. East-West Security Wiring (Mesh D2) & CI Ratchet Gates

### 7.1 Completing Mesh D2 (Closing PR #383's Remaining Wiring)
At `21ba2de`, keygen (`scripts/prod/mesh-keys.sh`) and `kid === iss` verification (`mesh-capability.ts`) exist, but no minter or JWKS server is wired. Wave 1 completes D2 cleanly across the 10 contexts:
1. **`packages/service-utils/src/mesh-minter.ts`:** Loads the context's mounted Ed25519 private key (`/run/secrets/mesh/<context>.pem`), signs 60-second JWTs (`iss = context`, `kid = context`, `aud = targetContext`, `sub = tenantId`, `jti = uuid`, `scope = internal:operation`), and caches per `(aud, scope)` for 30s.
2. **Local JWKS Distribution:** `scripts/prod/deploy.sh` mounts the generated read-only `mesh-jwks.json` public keyset into every context container (zero runtime dependency on a central JWKS server; instant key rotation via dual-kid bundle).
3. **Retire Static Token:** Once all 10 contexts mint/verify Mesh D2 tokens, delete `INTERNAL_SERVICE_TOKEN` and remove all 47 allowlisted files in `scripts/internal-token-allowlist.txt`.

### 7.2 Mandatory CI Quality & Security Ratchets (Wave 0 → Wave 1)
Every PR to `main` must pass these non-negotiable gates:

| Gate | Script / Workflow | Current Status (`21ba2de`) | Required v2.0 State |
|---|---|---|---|
| **Tenant Binding Static Gate** | `scripts/check-tenant-binding.mjs --check` | Passing (28/32; 24 many-writes, 6 timers) | **0 violations, 0 allowlisted timers/many-writes** across 10 contexts |
| **Live RLS Tenant Suites** | `.github/workflows/tenant-suites.yml` | 8/28 active DB services proved; 20 pending | **100% of bounded contexts (10/10)** proved against Postgres 16 `nexus_app` + negative control |
| **Internal Token / Mesh Guard** | `scripts/check-internal-token-compare.mjs` | **NOT in CI; failing live (9 errors)** | **Wired in CI (Wave 0)**, 0 errors; transitions to Mesh D2 enforcement in Wave 1 |
| **Dependency CVE Gate** | `pnpm audit --prod` + Trivy `exit-code: 1` | **Missing from CI** (contradicts `SECURITY-EXCEPTIONS.md`) | **Blocking in CI** after Next 15 & Fastify 5 upgrades |
| **Migration Replay Gate** | `scripts/db/migration-replay-gate.sh` | Passing (`allowlist: 0`, 30 schemas) | Passing (`allowlist: 0`, ≤10 context schemas) |
| **Event Contract Gate** | `scripts/check-event-contracts.mjs --check` | Passing only via **167 allowlisted gaps** | Passing with **`0` allowlisted gaps** |
| **OpenAPI Breaking-Change Gate** | `scripts/check-openapi-diff.mjs` *(new)* | Absent | Generated OpenAPI 3.1 diffed in CI; fails on unversioned breaking changes |
| **Route AuthZ & Realtime Guards** | `route-authz-coverage.test.ts`, `check-realtime-rooms.mjs` | Passing | Maintained across all 10 contexts |
| **Functional E2E & A11y** | `apps/web/e2e/*.spec.ts` + `tests/e2e/core-loop.e2e.test.ts` | Core loop + A11y in CI; 4 web E2E specs un-run | Core loop + critical web E2E (login, onboarding, custom module, CPQ→Quote→Invoice, WhatsApp/Portal) running in CI |
| **Live Host Cold-Start & Restore Proof** | `cold-start-gate.yml` + `pg-restore-drill.sh` | Cold-start green in CI; 0 real host runs | First real staging host verified with Claim 1 PROVEN, Claim 2 REFUTED, and monthly restore drill logged |
