# Nexus CRM: Best-in-Class Blueprint (v2.0)

**Version:** 2.0 (Strategic Architecture & Product Reset)  
**Date:** 16 December 2026  
**Prepared for:** Ahmed Zayed  
**Verified Baseline:** `main` at `21ba2de` (PR #386) — measured directly against live code, CI workflows, schemas, and tests, benchmarked against Zoho CRM, Salesforce Sales Cloud, and HubSpot Sales Hub.  
**Document Role:** North-star product, commercial, and capability blueprint. Companion architecture specifications follow in sequence: *(2) System Architecture (Bounded Contexts & Topology)*, *(3) Domain Brains (Use Cases & Deterministic Engines)*, and *(4) Wiring & Nervous System (Events, Outbox, Projections, Security & Integrations)*.

---

## 0. The Verdict in Seven Lines

1. **Nexus already has an enterprise-grade core, not a prototype.** At `21ba2de`, the repo contains 37 services, 33 Prisma schemas (357 models), 174 web routes, 234 API proxies, 419 test files, green CI on `main`, and 30/33 Prisma services wired with `createTenantScopedClient`. Its deepest assets—the metadata/formula/layout engine, CPQ 10-rule pricing waterfall, blueprint stage gates, 18-node workflow executor, quorum approvals, territories, quotas, commissions, and deal rooms—are the exact features incumbents gate to \$150–\$300/user/month tiers.
2. **Its bottleneck is no longer feature count—it is coherence, operational weight, and finishing the last mile.** Running 50 production containers (24.6 GiB RAM limits) and 36 databases on one host is unsellable to a mid-market IT team, while key revenue loops (WhatsApp quote-to-pay, ZATCA Phase 2 compliance, credit holds, custom-module propagation, sandbox UI, CRM public API, and live host deployment) stop short of production truth.
3. **You do not beat Salesforce, Zoho, and HubSpot by copying their horizontal suite.** You beat them by being the **only self-hosted, English-first B2B Revenue OS built for configured-product and regulated mid-market companies**—combining deep CPQ + B2B credit/settlement controls, WhatsApp-native quote-to-cash, multi-entity regional e-invoicing compliance (Saudi ZATCA, Egypt ETA, UAE FTA), per-tenant pricing, and VPC-private AI agents.
4. **Arabic & Multi-Language RTL are intentionally deferred to a Later Stage.** The core platform launches **English-first** to ship faster and nail operational, commercial, and AI excellence without paying a 174-screen translation/RTL tax on the critical path. Clean i18n boundaries remain in place so Arabic/RTL, Hijri calendars, and Arabic linguistic search activate cleanly in the post-launch internationalization wave.
5. **Four pillars decide the outcome:**
   - **System Consolidation:** 37 services / 36 DBs → **10 bounded contexts / ≤10 DBs**, retiring GraphQL federation for one REST + OpenAPI 3.1 surface.
   - **The Platform & Revenue Brain:** Deterministic engines (Metadata + Rollups, CPQ + Margin/Credit/Milestone/Co-Terming, Multi-Entity `LegalEntity` + `TaxComplianceAdapter`, Sandbox + Setup Audit Trail).
   - **The Connected Nervous System:** Transactional outbox, closed event contract registry, proven database-enforced RLS across every context, WhatsApp operational engine, and MENA/mid-market ERP bi-directional sync.
   - **VPC-Private AI Agents + Offline Mobile:** Grounded, reversible, autonomy-capped agents where deterministic engines compute every number—never the LLM.
6. **What we explicitly refuse:** A third-party App Marketplace, a full Marketing Automation suite, a sprawling BI suite, and a proprietary scripting language (Deluge clone).
7. **Sequencing rule:** Consolidate the architecture and lock the brain/nervous-system boundaries **before** building AI agents, mobile, or broad vertical features—otherwise every new capability pays a 4× microservice tax.

---

## 1. Competitive Landscape: What the Incumbents Actually Sell

Buyers do not pay for checkbox feature counts; they pay for risk reduction, speed to revenue, and architectural fit.

| Vendor | Core Moat | Structural Weakness | Copy | Refuse |
|---|---|---|---|---|
| **Zoho CRM** | Price + breadth (45+ bundled apps) + non-developer customisation (Blueprint, layouts, validation, territories). | Proprietary Deluge lock-in; uneven cross-app stitching; Zia is a menu of widgets rather than an executing agent; dated UX. | Customisation depth, Blueprint process gates, mid-market price discipline. | Deluge scripting; 45-app horizontal bundle sprawl. |
| **Salesforce Sales Cloud** | Metadata platform, sandboxes, permission architecture (OWD/sharing/FLS), compliance posture, partner ecosystem. | Punishing TCO (Revenue Cloud + Agentforce add-ons compound per seat); heavy consultant dependency; data locked in vendor cloud. | Metadata-as-platform, Sandbox & promotion governance, API-first posture, fail-closed permission model. | Per-seat compounding; partner-dependent complexity; premature AppExchange. |
| **HubSpot Sales Hub** | Time-to-value, clean unified CRM object model, in-workspace guided selling and UX polish. | Shallow customisation beyond standard objects; steep scaling costs; credit-metered AI makes budgets unpredictable; weak B2B CPQ/ERP settlement. | Day-1 onboarding velocity, unified record timeline, inline next-action UX. | Hub sprawl; unpredictable AI credit metering. |

**The Strategic Gap Nobody Owns:**  
Mid-market B2B companies (25–500 seats) selling configured products, multi-entity contracts, and regulated invoices—especially across MENA (Saudi Arabia, UAE, Egypt) and sovereign/regulated global verticals—are trapped between **HubSpot** (too shallow for CPQ, credit holds, and multi-entity compliance), **Zoho** (cloud-only, weak CPQ/settlement depth, WhatsApp bolted on), and **Salesforce** (3–5× too expensive and consultant-heavy). **Nexus owns that exact wedge.**

---

## 2. The Thesis (v2.0)

> **Nexus is the self-hosted, English-first B2B Revenue OS for configured-product and regulated mid-market companies that cannot afford Salesforce, have outgrown HubSpot, and refuse to surrender customer data to a multi-tenant US SaaS cloud.**

This thesis enforces six non-negotiable product principles:

1. **Quote-to-Cash is native, not an add-on.** Pipeline, CPQ pricing, margin floors, customer credit holds, discount approvals, payment milestones, post-dated cheques/wire proofs, withholding tax, multi-entity invoicing, and ERP reconciliation live in one revenue brain.
2. **WhatsApp is a first-class revenue channel, not a notification webhook.** A buyer receives a priced quote on WhatsApp, asks questions within a tracked 24-hour Meta session window, approves with a legally auditable hash/OTP trail, and settles via payment link or wire proof—without a portal login and without rep retyping.
3. **Multi-entity tax & e-invoicing compliance is a structural moat.** Each tenant supports multiple `LegalEntity` subsidiaries with pluggable `TaxComplianceAdapter` drivers (Saudi ZATCA Phase 2, Egypt ETA v1.0, UAE FTA/Peppol) and bi-directional accounting sync to the ERPs mid-market companies actually run (Odoo, Qoyod, Daftra, Wafeq, Zoho Books, SAP Business One, Dynamics 365 BC).
4. **Sovereign, provably private self-hosting.** The entire platform deploys cleanly inside the customer's own VPC or on-premise hardware (≤10 bounded contexts, ≤10 databases, <8 GiB baseline RAM for a 50-seat org), with database-enforced tenant isolation (RLS), one-command deploy/rollback, and verified backup/restore.
5. **Private AI that executes work without inventing numbers.** Agents run against self-hosted VPC models by default (with an optional PII-redacted cloud mode), inherit RBAC/RLS permissions, obey per-tenant autonomy caps, record every action with 1-click undo, and **delegate 100% of pricing, tax, credit, and forecast math to deterministic engines**.
6. **Per-tenant + usage pricing, not per-seat compounding.** Monetized through platform tiers + usage metering (custom modules, workflow executions, WhatsApp conversations, e-invoice clearances, AI agent runs, sandboxes) rather than taxing every new employee seat.

**Explicitly Staged for Later (Post-Launch Internationalization Wave):**
- **Arabic UI localization, full RTL layout mirroring, Arabic webfonts, Hijri dual-date UI rollout, GCC Sun–Thu calendar defaults, and Arabic linguistic search/dedupe.** All UI strings will continue using clean i18n hooks and logical CSS standards incrementally, so enabling Arabic/RTL in the Internationalization Wave requires zero architectural rework while keeping v2 launch velocity focused on core product, consolidation, and revenue depth.

---

## 3. What "Best in Class" Means: The 7 Buyer Tests (v2.0)

Every architecture, brain, and wiring decision must pass these seven concrete buyer tests. Anything outside them is optional.

| # | Buyer Test | Pass Condition (v2.0) |
|---|---|---|
| **1** | **First value in a day** | A new tenant selects an industry starter template, imports accounts, contacts, and open deals from CSV/Excel with mapping and deduplication, and operates a live pipeline before lunch—no consultant required. |
| **2** | **Reshape without a developer** | An admin creates a custom module with fields, formulas, **rollup summary fields**, a page layout, validation rules, and fail-closed permissions in <30 minutes—and it automatically appears in navigation, record detail, global search, reports, REST API, and mobile. |
| **3** | **Trust every number** | Every executive dashboard KPI comes from server-side aggregates (never truncated client lists or synthetic targets), drills down to the underlying records, surfaces degraded errors instead of silent zeros, enforces credit/margin rules deterministically, and preserves immutable field and forecast-submission audit trails. |
| **4** | **Change without fear** | An admin tests metadata changes in a Sandbox environment, reviews a field-level diff with **automatic layout-breakage guards**, promotes with independent approval, inspects a Setup Audit Trail, and can roll back both configuration and deployments in one command. |
| **5** | **Close revenue where buyers live** | A buyer on WhatsApp receives a priced quote PDF, interacts inside a managed 24-hour Meta session window, approves with a timestamped hash/OTP audit trail, and pays via regional payment link (Moyasar/Tap/Mada/card) or verified wire/milestone schedule—with the cleared e-invoice (ZATCA/ETA/FTA) synced automatically to their ERP. |
| **6** | **AI that does work safely** | A VPC-private agent drafts follow-ups, converts WhatsApp/email/voice-note requests into engine-priced quotes, cleans duplicates, and explains forecast variance—strictly grounded in records, gated by per-tenant autonomy caps, reversible with 1-click undo, and incapable of inventing a financial number. |
| **7** | **Own and operate it** | The entire stack runs in the customer's VPC on ≤10 bounded contexts / ≤10 databases with database-enforced RLS proven in CI, zero launch-blocking CVEs, automated encrypted backups with app-role restore verification, and guaranteed customisation survival across version upgrades. |

---

## 4. Honest Measured Baseline (`21ba2de`, 16 Dec 2026)

Judged strictly from verified source code, live CI runs, and runtime checks—not historical planning docs.

| Capability | Verified Code Evidence (`21ba2de`) | Verdict |
|---|---|---|
| **Metadata & Customisation Engine** | `metadata-service` (7.9k LOC, 27 models): custom modules, 631-LOC formula engine, visual layout & ER builders, validation rules, global picklists, backend `Environment`/`MetadataPromotion`. *Gaps:* custom modules missing from sidebar, detail route, global search, reports, sharing, FLS, promotions; no rollup fields; no Sandbox/Promotion UI or layout-breakage guard. | **Strong core, incomplete runtime surface** |
| **CPQ & Revenue Engine** | `finance-service` (20.6k LOC, 50 models): 10-rule pricing waterfall (Decimal.js), kits, RFQ, revisions, discount requests, AR invoice issuer, tax fraction `[0,1]`, payment reconciliation, clawbacks, deal splits. *Gaps:* `creditLimit` not enforced; global env `MIN_MARGIN_PCT`; single global env TRN (no `LegalEntity`); no milestones/PDC/WHT; no subscription co-terming/proration; manual-only AR payments; stale `quotes-service` remnant. | **Deep core, missing B2B settlement & credit controls** |
| **Regional E-Invoicing (ZATCA / ETA / FTA)** | `finance-service/src/lib/zatca.ts` exists, **but has 4 Phase 2 compliance bugs** (invalid per-tag base64 TLV-QR, JSON-hashed XML, missing XAdES/PIH/ICV + mismatched UUIDs, single env TRN). No Egypt ETA or UAE FTA adapter. | **Broken for live production clearance** |
| **Process, Workflow & Approvals** | `workflow-service` (12.5k LOC, 18 nodes, pause/resume/fork/join, idempotent claims), `blueprint-service` (hard gate on stage moves), `approval-service` (N-of-M quorum), `territory-service` (rule engine). | **Real & production-grade** |
| **Security, Permissions & Tenant Isolation** | CI **green**; 30/33 Prisma services wire `createTenantScopedClient`; fail-closed `sharing.ts`; Caddy TLS + loopback-only bindings; PR #132 restore-drill `app-connect-probe.sh`; 0-allowlist migration replay. *Gaps:* 20/28 DB services still pending in `tenant-suites.yml` (incl. `auth`, `crm`, `finance`, `workflow`, `metadata`); `check-internal-token-compare.mjs` un-wired from CI and failing (9 errors); `workflow-service` GraphQL JWT unverified; 2 launch-blocking CVEs (Next 14, Fastify 4); `pnpm audit` missing from CI; no `LICENSE`; 43+ root clutter files; 2 scripts leak `159-65-32-72.sslip.io`. | **Strong momentum, launch blockers open** |
| **Reporting, Dashboards & Forecasting** | BI `WidgetCard` + `DrilldownDrawer`, `/analytics/reports/builder`, ClickHouse 7 projections, hardened `snapshot.job.ts`. *Gaps:* Main Executive Dashboard uses client `limit: 100`, synthetic `1.05×` targets, `$0` error tiles, no drill-down; `/reports/builder` broken stub; zero Forecast Submission UI; `forecast-hierarchy` silent `0.00` on analytics 401/403; no ClickHouse RLS. | **Mixed — executive trust defects open** |
| **WhatsApp & Communications** | Meta Graph API v19.0 outbound + `send-quote/:quoteId`, HMAC status webhook, rules-only chatbot, basic 1:1 chat screen. *Gaps:* zero WhatsApp integration in quote/deal/portal UI; no 24h session window tracker, template lifecycle, opt-in ledger, interactive approve/pay flow, or voice-note capture. | **Thin plumbing, missing revenue workflow** |
| **Public API, Connectors & ERP Sync** | 5 OpenAPI specs, strong HMAC/SSRF-protected outbound webhooks, scoped `nx_live_` API keys, version gate. *Gaps:* `/ext/*` exposes only 12 finance/webhook paths (**0 CRM objects**), 2 endpoints are 202 no-op stubs, open webhook event string array, global/IP rate limits, no OAuth server; 6/8 connectors silently succeed with `0` records; zero MENA ERP connectors. | **Incomplete & silently misleading** |
| **Operational Footprint** | **50 active prod containers (24.62 GiB RAM limits)**, **36 DBs** in `init.sql`, 37 service dirs (3 deprecated dirs not deleted; phantom `nexus-accounts`/`nexus-contacts` Helm/K8s remnants); 0 real host deploys executed; `@nexus/domain-core` used by only 2/37 services; 167 allowlisted event contract gaps. | **Unsellable operational weight** |
| **AI Agents** | Heuristic logistic regression (`scoring.service.ts`) + regex chatbot + dashboard array sorting. Zero LLM/agent/vector SDKs anywhere. | **Absent (0%)** |
| **Mobile** | Web-only (`apps/web`). Static PWA `sw.js` blocks offline API/HTML (`offline.html` wall). | **Absent (0%)** |
| **Arabic / RTL *(Deferred)*** | 566/566 keys in `ar.json`, but only 5 UI files call `useT()`, no Arabic font, LTR portal. | **Deferred to Later Stage** |

---

## 5. Target System Shape: Architecture, Brains & Nervous System (Preview)

This blueprint locks four architectural decisions that govern the follow-on **System Architecture**, **Domain Brains**, and **Wiring & Nervous System** specifications:

### A. System Consolidation: 37 Services → 10 Bounded Contexts (≤10 Databases)

| # | Bounded Context | Absorbs (Existing Services) | Core Responsibility |
|---|---|---|---|
| 1 | **`identity`** | `auth-service`, `@nexus/security` | Tenants, users, roles, sessions, SSO (SAML/OIDC), SCIM, MFA, IP rules, scoped API keys, usage/entitlement metering |
| 2 | **`platform`** | `metadata-service`, `audit-consumer`, `feature-flags` | Custom modules/fields/formulas/**rollups**, layouts, validation, sharing/FLS, Sandbox & Promotions, Setup Audit Trail, immutable audit log |
| 3 | **`customer`** | `crm-service` (accounts/contacts), `activities-service`, `notes-service` | Accounts, contacts, hierarchies, buying committees, activities, notes, **E.164 phone canonicalization & deduplication**, consent |
| 4 | **`revenue`** | `crm-service` (leads/deals), `finance-service`, `billing-service`, `incentive-service` *(delete `leads`/`deals`/`quotes`-service)* | Leads, deals, pipelines, **deal velocity & stale-deal hygiene**, CPQ waterfall, **margin guardrails**, **credit holds**, **`LegalEntity`**, **milestones/PDC/WHT**, **co-terming/renewals**, **`TaxComplianceAdapter` (ZATCA/ETA/FTA)**, invoices, payments, commissions |
| 5 | **`automation`** | `workflow-service`, `approval-service`, `blueprint-service`, `cadence-service`, `territory-service`, `campaign-service` | Workflow DAGs, N-of-M approvals, blueprint stage gates, cadences, territories/routing, SLA escalations |
| 6 | **`engagement`** | `comm-service`, `email-sync-service`, `notification-service`, `realtime-service`, `chatbot-service` | **WhatsApp operational engine (24h window/templates/approve-pay, E.164 sender matching)**, email sync, shared inbox, notifications, realtime sockets |
| 7 | **`intelligence`** | `analytics-service`, `reporting-service`, `planning-service`, `search-service`, `data-service` | ClickHouse projections, report engine, executive KPIs, forecasts & submissions, quotas, global search, CSV/migration import & export |
| 8 | **`service`** | `ticket-service`, `knowledge-service`, `portal-service` | Tickets, SLAs, escalations, knowledge base, token-pinned Customer Portal & Deal Rooms |
| 9 | **`content`** | `document-service`, `storage-service`, `integration-service` | PDF rendering, files/storage, e-sign, **Object-Level Public REST API**, webhooks, **MENA ERP/Accounting sync connectors** |
| 10 | **`agents`** *(Wave 3)* | *(New)* | VPC-private LLM gateway, PII redaction proxy, RBAC/RLS tool registry, autonomy policy engine, `AgentActionLog` with 1-click undo |

*Infrastructure retained outside contexts:* `outbox-relay` (or embedded per-context relay workers), Postgres 16 + PgBouncer, Redis, Kafka/Redpanda, ClickHouse, Meilisearch, Object Storage (MinIO/S3), Caddy TLS edge.  
*Retired permanently:* `graphql-gateway`, `router-coprocessor`, `leads-service`, `deals-service`, `quotes-service`, phantom `accounts`/`contacts` Helm & K8s artifacts, and 43+ root prompt/audit files (archived to `docs/history/`).

### B. The Brains: Canonical Domain Core & Deterministic Engines
All business decisions move out of thin routes into `@nexus/domain-core` use cases calling **12 shared deterministic engines** (Validation, Coding/Auto-Numbering, Formula & Rollup, CPQ Pricing & Margin, Credit & AR Exposure, Settlement/Milestone/Co-Terming, Multi-Entity & `TaxComplianceAdapter`, Blueprint/State-Machine & Deal Velocity, Approval, Workflow, Assignment/Territory & Entitlement Metering, and Deduplication & E.164 Canonicalization) plus the **13th Brain** (Private-AI Governance & Autonomy Engine in Wave 3). **Rule:** Routes only authenticate, authorize, validate DTOs, invoke one use case, and serialize; AI agents invoke the exact same use cases and never bypass deterministic math.

### C. The Nervous System: Events, Outbox, Projections & Zero-Trust Wiring
- **Single API Surface:** REST + generated, CI-diffed **OpenAPI 3.1** across all internal BFF and external `/api/v1/ext/*` routes (GraphQL removed).
- **Transactional Outbox Everywhere:** Every state-changing use case writes domain state + outbox event in one database transaction.
- **Closed Event Contract Registry (`contracts/`):** Burn down the 167 allowlisted event contract gaps; publish a closed, versioned webhook event catalog validated at subscribe time.
- **Zero-Trust Isolation & Mesh:** Database-enforced RLS (`nexus_app` + `policies`) verified in CI for every bounded context; Mesh D2 per-issuer signed tokens (`kid === iss`) replacing shared static tokens; per-token Redis-backed rate limiting.

---

## 6. The Four Product Layers to Build

### Layer 1 — Platform & Governance Moat *(75% built in backend, finishing runtime & UX)*
- Full custom-module propagation (sidebar nav, `[recordId]` detail view, global search, reports, sharing, FLS, promotions).
- **Rollup Summary Fields** on `metadata-service` driving live Account/Deal aggregates.
- **Sandbox & Promotion UI** with **layout-breakage guard**, full metadata object coverage, and a real **Setup Audit Trail**.
- **Object-Level Public REST API** (`contacts`, `accounts`, `deals`, `leads`, `activities`, `tickets`, `quotes`, `invoices`, `products`, `reports`), cursor pagination, per-token rate limits, OAuth2 client credentials/auth-code, and closed webhook catalog.
- **Per-Tenant Usage & Entitlement Metering** across modules, workflows, WhatsApp, e-invoicing, AI runs, and sandboxes.
- **Day-1 Onboarding:** Unified CSV/Excel importer (accounts + contacts + **deals**) with dedupe and 3 B2B vertical starter templates.

### Layer 2 — Regulated B2B Revenue & Settlement Engine *(65% built, closing MENA/B2B enterprise logic)*
- **Multi-Entity (`LegalEntity`)** subsidiaries with independent VAT/TRN, numbering, IBAN, currency, and compliance credentials.
- **Enforced Credit Limit & AR Aging Holds** gating order conversion and invoicing via `approval-service`.
- **Tenant/Category Margin Guardrails** with live rep margin simulation.
- **B2B Settlement Engine:** Payment milestones/installments, wire-transfer proof verification, Post-Dated Cheque (PDC) maturity tracking, and Withholding Tax (WHT).
- **Subscription Amendments, Co-Terming & Auto-Uplift Renewals.**
- **Pluggable `TaxComplianceAdapter`:** Compliant Saudi **ZATCA Phase 2** (fixed TLV/UBL/XAdES/PIH), **Egypt ETA v1.0**, and **UAE FTA/Peppol**.
- **Regional Payment Gateways:** Moyasar / Tap (Mada, Apple Pay, cards) alongside Stripe for non-GCC tenants.

### Layer 3 — WhatsApp-Native Selling & ERP Ecosystem *(25% built)*
- **WhatsApp Business Operational Engine:** 24-hour Meta session-window management, HSM template lifecycle, opt-in/opt-out ledger, per-tenant WABA routing.
- **WhatsApp Quote → Approve → Pay End-to-End:** Send priced quote PDF from Quote/Deal screens, capture legally auditable interactive approval (phone match + quote hash + optional OTP), auto-issue invoice + payment link or milestone wire instructions in-thread.
- **MENA & Mid-Market ERP Bi-Directional Sync:** Idempotent revenue/customer/payment sync adapters for **Odoo, Qoyod, Daftra, Wafeq, Zoho Books, SAP Business One, and Dynamics 365 BC**—feeding live AR balances back into Credit Holds and cash-collected commissions.

### Layer 4 — VPC-Private AI Agents & Offline Field Mobile *(0% built — strictly post-consolidation)*
- **Private-AI Governance Foundation:** Self-hosted VPC OpenAI-compatible gateway (vLLM/Ollama) + optional PII-redacted cloud mode, `VPC_ONLY_AI` tenant hard policy, Per-Tenant Autonomy Matrix (`Suggest` / `Draft & Approve` / `Auto Within Caps`), and `AgentActionLog` with 1-click undo.
- **7 Grounded Agents (in launch priority order):**
  1. **WhatsApp & Email Quote Agent** — turns buyer messages into engine-priced quotes routed for approval.
  2. **Follow-Up Agent** — reads deal/thread/activity gaps, drafts contextual follow-ups, logs actions.
  3. **Data Hygiene Agent** — detects duplicates/stale records, proposes reversible merges.
  4. **Forecast & Revenue Risk Agent** — explains submission vs. pipeline variance, cites exact deals and AR/credit risks.
  5. **Voice-Note & Call Agent** — transcribes WhatsApp voice notes & calls into structured activities, next steps, and field updates.
  6. **Onboarding Agent** — converts spreadsheets into configured pipelines, fields, and starter dashboards.
  7. **Admin Agent** — explains org configuration and proposes reviewable Sandbox metadata diffs.
- **Offline-First Field Mobile App (`apps/mobile`):** React Native / Expo with local SQLite sync queue for offline visit logs, photos, voice notes, WhatsApp quick-launch, and push discount approvals.

---

## 7. Prioritized Gap Register

### P0 — Must Close to Ship a Credible, Sellable Product
1. **Trust Surface, Security Truth & First Live Host:** Add `LICENSE` (or set private), archive 43+ root clutter files to `docs/history/`, purge `159-65-32-72.sslip.io`, wire & fix `check-internal-token-compare.mjs`, enforce `pnpm audit`/Trivy in CI, patch Next.js 14 & Fastify 4 CVEs, merge stranded bug-fix PRs, finish remaining 20 services in `tenant-suites.yml`, and execute the first live staging deploy + restore drill.
2. **Executive Data & Connector Honesty:** Fix main Executive Dashboard (`limit: 100`, `1.05×` synthetic targets, `$0` error tiles, drill-down), kill broken `/reports/builder` & dead buttons, wire Forecast Submission UI + `forecast-hierarchy` internal route, and make unimplemented connectors fail loudly instead of returning 0 records.
3. **Architecture Consolidation:** Collapse 37 services / 36 DBs → **10 bounded contexts / ≤10 DBs**, retire `graphql-gateway` & `router-coprocessor`, delete `leads`/`deals`/`quotes`-service & phantom Helm/K8s remnants, and close the 167 event-contract allowlist gaps.
4. **Regulated B2B Revenue Completeness:** `LegalEntity`, enforced Credit Holds, tenant Margin Guardrails, Milestones/PDC/WHT, fixed ZATCA Phase 2 + `TaxComplianceAdapter` (ETA/UAE FTA), and Moyasar/Tap payment gateway.
5. **WhatsApp Quote-to-Pay Engine:** 24-hour Meta session window, template lifecycle, interactive auditable approval + payment link end-to-end.
6. **Platform Moat Finish:** Custom modules in nav/detail/search/reports/sharing/FLS, Rollup Summary Fields, Sandbox/Promotion UI + layout-breakage guard + Setup Audit Trail, Object-Level Public REST API + per-token rate limits, unified Day-1 onboarding (incl. deals import).
7. **VPC-Private AI Runtime & Offline Mobile** *(Wave 3, strictly after P0 #1–#6)*.

### P1 — High-Value Deal Accelerators
8. **MENA / Mid-Market ERP Sync** (Odoo, Qoyod, Daftra, Wafeq, Zoho Books, SAP B1, Dynamics BC).
9. **Subscription Co-Terming, Proration & Auto-Uplift Renewals.**
10. **Per-Tenant Usage & Entitlement Metering.**
11. **Shared Email Inbox Depth** (Microsoft 365 Graph sync wired, shared queues, threading) & **Telephony** (click-to-call, recording, transcription).
12. **Enterprise Identity & Migration:** OIDC SSO, SCIM provisioning, Salesforce/HubSpot/Zoho object-aware migration importers, Web-to-Lead forms, and field-level encryption.

### Deferred — Later Stage (Internationalization Wave)
- **Arabic UI localization & full RTL mirroring** (wiring `useT()` across all screens, loading Arabic webfonts, logical CSS audit, portal RTL).
- **Hijri calendar rollout & GCC Sun–Thu working-week defaults.**
- **Arabic linguistic search/deduplication** (Alef/Ta-Marbuta/Yeh/Tashkeel/Eastern-Arabic numeral normalization) and **Arabic dialect voice-note/agent fluency**.

### Refused — Explicitly Out of Scope
- Third-party App Marketplace & revenue-share ecosystem (until paying customers demand it on top of a proven Object API + Sandbox).
- Full Marketing Automation suite.
- Full BI / Data-Warehouse visualization suite.
- Proprietary scripting language (Deluge clone).

---

## 8. Competitive Scorecard (0–5, Mid-Market Regulated B2B Buyer)

| Dimension | Zoho | Salesforce | HubSpot | Verified Today (`21ba2de`) | After Waves 0–2 (Core + Wedge) | After Wave 3 (+ Private AI & Mobile) |
|---|---:|---:|---:|---:|---:|---:|
| Core sales objects & pipeline | 4 | 5 | 5 | 4.0 | 4.5 | 4.5 |
| CPQ, credit holds & B2B settlement | 3 | 5 | 3 | 4.2 | **5.0** | **5.0** |
| Multi-entity e-invoicing & ERP fit | 2 | 2 | 1 | 1.5 | **5.0** | **5.0** |
| Customisation without code (+ rollups) | 5 | 5 | 2 | 3.5 | **4.8** | **5.0** |
| Process automation & approvals | 4 | 5 | 4 | 4.0 | 4.5 | 4.5 |
| Forecasting, reporting & number trust | 4 | 5 | 4 | 3.0 | 4.3 | 4.6 |
| WhatsApp-native revenue execution | 2 | 2 | 2 | 1.8 | **5.0** | **5.0** |
| Platform, sandbox & public API | 3 | 5 | 3 | 1.5 | **4.5** | **4.5** |
| Operations, sovereignty & trust | 3 | 5 | 3 | 2.5 | **4.8** | **4.8** |
| AI & autonomous execution | 3 | 5 | 4 | 0.0 | 0.0 | **4.8** *(VPC-private)* |
| Mobile (field sales) | 4 | 4 | 4 | 0.5 | 0.5 | **4.0** |
| Total cost of ownership (per-tenant) | 4 | 1 | 3 | 2.5 | **5.0** | **5.0** |

---

## 9. Strategic Execution Roadmap (Waves 0–4)

| Wave | Theme | Key Outcomes & Exit Criteria | Target Horizon |
|---|---|---|---|
| **Wave 0** | **Stabilize, Clean & Prove Live** | `LICENSE` added, root clutter archived, IP leaks purged, `check-internal-token-compare.mjs` + `pnpm audit` in CI, Next 15 & Fastify 5 patched, open bug-fix PRs merged, all DB services passing `tenant-suites.yml`, executive dashboard/forecast/connector lies fixed, **first real staging host deploy + restore drill recorded**. | 1–2 weeks |
| **Wave 1** | **Consolidate Architecture, Brain & Nervous System** | **37 services → 10 bounded contexts (≤10 DBs)**; GraphQL retired; REST + CI-guarded OpenAPI 3.1; `@nexus/domain-core` + deterministic engines standardized; 167 event-contract gaps burned down; Mesh D2 signed tokens wired. | 4–6 weeks |
| **Wave 2** | **Revenue Depth, WhatsApp Engine & Platform Moat** | `LegalEntity` + fixed ZATCA Phase 2 / Egypt ETA / UAE FTA `TaxComplianceAdapter`; Credit Holds, Margin Guardrails, Milestones/PDC/WHT, Co-Terming; Moyasar/Tap payments; WhatsApp 24h window + auditable Quote→Approve→Pay; Custom modules everywhere + Rollups + Sandbox/Promotion UI + Setup Audit Trail; CRM Object Public API + per-token rate limits; MENA ERP sync (Odoo/Qoyod/Daftra first); Day-1 onboarding + usage metering. | 6–8 weeks |
| **Wave 3** | **VPC-Private AI Agents & Offline Mobile** | `agents` context with VPC-first model gateway, `VPC_ONLY_AI` hard policy, PII redaction proxy, autonomy matrix, `AgentActionLog` 1-click undo; top 5 agents live (Quote, Follow-Up, Hygiene, Forecast, Voice-Note); `apps/mobile` offline React Native field app. | 8–12 weeks |
| **Wave 4** | **Later Stage — Arabic & Internationalization** | Full Arabic UI (`useT()` across all screens), RTL layout audit & Arabic typography, Portal Arabic/RTL, Hijri dual-date & GCC Sun–Thu working week, Arabic linguistic search/dedupe, and Arabic-dialect voice-note/agent support. | Post-Launch |

---

## 10. Next Architecture Artifacts in This Strategic Series

This v2.0 Blueprint is the first of four locked design documents:
1. **Blueprint v2.0** (`docs/nexus-crm-blueprint.md`) — *Complete (this document).*
2. **System Architecture v2.0** (`docs/architecture/SYSTEM_ARCHITECTURE_V2.md`) — Exact 10-context module boundaries, database consolidation & migration strategy, REST/OpenAPI edge topology, GraphQL retirement plan, RLS posture model, and self-hosted deployment footprint.
3. **Domain Brains Specification** (`docs/architecture/DOMAIN_BRAINS_V2.md`) — `@nexus/domain-core` contract, canonical use cases, and deterministic engine specs (`LegalEntity`, Credit Holds, Margin Guardrails, Milestones/PDC/WHT, Co-Terming, `TaxComplianceAdapter`, Rollup Engine, Private-AI Autonomy Engine).
4. **Wiring & Nervous System Specification** (`docs/architecture/NERVOUS_SYSTEM_V2.md`) — Transactional outbox, closed event catalog & schemas, projection pipelines, WhatsApp WABA state machine, ERP sync architecture, Mesh D2 auth, and CI enforcement ratchets.
