# Nexus CRM Canonical Architecture (v2.0)

**Version:** 2.0 (Updated 16 December 2026 — aligned with Blueprint v2.0 & Architecture Suite)  
**Detailed Specifications:**
- [Nexus CRM Blueprint v2.0](../nexus-crm-blueprint.md)
- [System Architecture v2.0](./SYSTEM_ARCHITECTURE_V2.md) — 10 Bounded Contexts, DB Consolidation, REST/OpenAPI 3.1, Topology
- [Domain Brains v2.0](./DOMAIN_BRAINS_V2.md) — `@nexus/domain-core`, Use Cases, 12 Deterministic Engines + Private-AI Autonomy Engine
- [Wiring & Nervous System v2.0](./NERVOUS_SYSTEM_V2.md) — Transactional Outbox, Closed Events, Projections, WhatsApp WABA, MENA ERP Sync, Mesh D2

---

## Core Principle

The UI is organized by user workflow. Business logic is organized by **bounded-context ownership** and **deterministic engines**.

- **Single API Surface:** REST + generated, CI-diffed **OpenAPI 3.1** (`graphql-gateway` and `router-coprocessor` are retired).
- **English-First Core:** Launch English-first with clean i18n boundaries; Arabic/RTL, Hijri, and Arabic linguistic normalization activate in Wave 4 (Post-Launch Internationalization).
- **Zero-Trust Multi-Tenancy:** Every bounded context runs as non-owner `nexus_app` with PostgreSQL RLS enforced, and east-west calls authenticate via Mesh D2 signed tokens (`kid === iss`).

---

## The 10 Canonical Bounded Contexts (≤10 Databases)

| # | Context | Owns | Absorbs from Legacy 37-Service Split |
|---|---|---|---|
| 1 | **`identity`** | Tenants, users, roles, sessions, SAML/OIDC SSO, SCIM, MFA, IP rules, scoped API keys, **per-tenant usage & entitlement metering** | `auth-service`, `@nexus/security`, metering from `billing-service` |
| 2 | **`platform`** | Custom modules/fields, formulas, **rollup summary fields**, layouts, validation, sharing/FLS, Sandbox & Promotions (with layout-breakage guard), Setup Audit Trail, immutable audit log | `metadata-service`, `audit-consumer`, `@nexus/feature-flags` |
| 3 | **`customer`** | Accounts, contacts, hierarchies, buying committees, activities, notes, **E.164 phone canonicalization & deduplication**, consent | `crm-service` (customer subset), `activities-service`, `notes-service` |
| 4 | **`revenue`** | Leads, deals, pipelines, deal velocity/hygiene, CPQ waterfall, **tenant margin guardrails**, **credit holds**, **`LegalEntity`**, **milestones/PDC/WHT**, **co-terming/renewals**, **`TaxComplianceAdapter` (ZATCA/ETA/FTA)**, invoices, payments, commissions | `crm-service` (sales subset), `finance-service`, `incentive-service`, `billing-service` (subscriptions) — *retires `leads`/`deals`/`quotes`-service* |
| 5 | **`automation`** | Workflows (18+ nodes), N-of-M approvals, blueprint stage gates, cadences, territories/routing, campaigns, SLA escalations | `workflow-service`, `approval-service`, `blueprint-service`, `cadence-service`, `territory-service`, `campaign-service` |
| 6 | **`engagement`** | **WhatsApp Business operational engine (24h session window, HSM templates, opt-in ledger, auditable Quote→Approve→Pay)**, email sync, shared inbox, notifications, realtime sockets | `comm-service`, `email-sync-service`, `notification-service`, `realtime-service`, `chatbot-service` |
| 7 | **`intelligence`** | ClickHouse tenant-guarded projections, report engine, executive KPIs, forecasts & submissions, quotas, Meilisearch (standard + custom objects), CSV/migration import & export | `analytics-service`, `reporting-service`, `planning-service`, `search-service`, `data-service` |
| 8 | **`service`** | Tickets, SLAs, escalations, knowledge base, CSAT, token-pinned Customer Portal & Deal Rooms | `ticket-service`, `knowledge-service`, `portal-service` |
| 9 | **`content`** | PDF documents, object storage, e-sign, **Object-Level Public REST API**, webhooks, **MENA ERP bi-directional sync** (Odoo, Qoyod, Daftra, Wafeq, Zoho Books, SAP B1, Dynamics BC) | `document-service`, `storage-service`, `integration-service` |
| 10 | **`agents`** *(Wave 3)* | VPC-private LLM gateway, `VPC_ONLY_AI` hard policy, PII redaction proxy, RBAC/RLS tool registry, Per-Tenant Autonomy Matrix, `AgentActionLog` with 1-click undo | *(New)* |

---

## The 12+1 Canonical Engines

Engines live as shared deterministic domain modules invoked by `@nexus/domain-core` use cases—never copied into routes and never bypassed by AI agents:

1. **Validation & Field-Governance Engine** (`platform`) — validation rules, record locks, fail-closed sharing & FLS across standard + custom objects.
2. **Legal Coding & Auto-Numbering Engine** (`platform`/`revenue`) — gap-free per-`LegalEntity` document/ICV sequences.
3. **Formula, Rollup Summary & Promotion Engine** (`platform`) — synchronous formulas, Account/Deal rollup fields, Sandbox diffs with layout-breakage guards.
4. **CPQ Pricing & Margin Guardrail Engine** (`revenue`) — Decimal.js 10-rule waterfall, tenant/category floor margins, live margin simulation.
5. **Credit Limit & AR Aging Hold Engine** (`revenue`) — exposure math (`openAR + pendingOrders + quote`), overdue checks, Finance credit-hold routing.
6. **Settlement, Milestone, PDC, WHT & Co-Terming Engine** (`revenue`) — installment schedules, wire proofs, post-dated cheque lifecycle, withholding tax, subscription proration & uplift renewals.
7. **Multi-Entity & `TaxComplianceAdapter` Engine** (`revenue`) — `LegalEntity` ledger + pluggable ZATCA Phase 2 (fixed TLV/UBL/XAdES/PIH), Egypt ETA v1.0, UAE FTA/Peppol.
8. **Blueprint State-Machine & Deal Velocity Engine** (`automation`/`revenue`) — mandatory stage transition gates + stale-deal hygiene.
9. **Quorum Approval Engine** (`automation`) — multi-step N-of-M approvals wired to discounts/margins, credit holds, metadata promotions, and Wave 3 agent tasks.
10. **Workflow Automation Engine** (`automation`) — idempotent DAG execution, cycle cap, pause/resume, fork/join, versioning.
11. **Assignment, Territory & Entitlement Metering Engine** (`automation`/`identity`) — deterministic routing + per-tenant usage/quota enforcement.
12. **Deduplication & E.164 Canonicalization Engine** (`customer`) — E.164 phone normalization, deterministic/fuzzy dedupe, reversible merges (with Wave 4 Arabic text-normalizer hook).
13. **Private-AI Governance & Autonomy Engine** (`agents`, Wave 3) — VPC-first model routing, PII redaction, autonomy caps, grounded tool execution, 1-click undo.

---

## Target Request & Event Flow

```mermaid
flowchart TD
  Caller["Web UI / Public REST / WhatsApp / Agent"] --> Route["REST Route (Auth + RBAC + Zod DTO)"]
  Route --> UseCase["@nexus/domain-core BusinessUseCase"]
  UseCase --> Validation["Engine 1: Validation & FLS"]
  UseCase --> Engines["Engines 2-12: Pricing / Credit / Tax / Settlement / Blueprint"]
  UseCase --> TX["Tenant-Scoped Prisma $transaction (nexus_app + RLS)"]
  TX --> DB[("Context PostgreSQL DB")]
  TX --> Audit["Immutable Audit & Setup Trail"]
  TX --> Outbox["Transactional OutboxMessage"]
  Outbox --> Kafka["Kafka / Redpanda (Closed Event Catalog)"]
  Kafka --> Intelligence["ClickHouse + Meilisearch + Forecasts"]
  Kafka --> Automation["Workflows + Approvals + SLAs"]
  Kafka --> Engagement["WhatsApp WABA + Timeline + Realtime + Notifications"]
  Kafka --> ERP["MENA ERP Bi-Directional Sync + Webhooks"]
```

---

## Route & Compatibility Rules

### Route Rule
Routes are controllers only. A route may: authenticate, authorize, parse/validate input DTO, construct `ExecutionContext`, call **one** `BusinessUseCase`, and serialize `DomainResult<T>`. A route must **never** compute money/tax/credit math, orchestrate multiple aggregates directly, write raw tables outside use cases, or publish directly to Kafka.

### Consolidation & Compatibility Rule
During Wave 1 consolidation (37 → 10 contexts):
- Consolidate one bounded context per PR series.
- Keep existing frontend and public URL prefixes routed through the single REST edge during transition; delete compatibility routes only after contract + E2E tests confirm zero callers remain.
- Delete absorbed service directories (`leads-service`, `deals-service`, `quotes-service`, `graphql-gateway`, `router-coprocessor`) and phantom Helm/K8s/DB artifacts once each target context passes `migration-replay-gate.sh` and `tenant-suites.yml`.
