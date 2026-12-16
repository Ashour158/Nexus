# Nexus CRM v2.0 — 7-Day Dual-Agent War-Room Execution Plan

**Start Date:** 16 December 2026  
**Baseline:** `main` at `21ba2de` (PR #386)  
**Target:** Code-complete, production-hardened Nexus CRM v2.0 (English-first, everything except Wave 4 Arabic/RTL) deployed and proven on a live staging host in **7 days**, powered by **Antigravity** and **Codex** running strictly non-overlapping parallel swimlanes.

**Authoritative Specs:**
- [Blueprint v2.0](./nexus-crm-blueprint.md)
- [System Architecture v2.0](./architecture/SYSTEM_ARCHITECTURE_V2.md)
- [Domain Brains v2.0](./architecture/DOMAIN_BRAINS_V2.md)
- [Wiring & Nervous System v2.0](./architecture/NERVOUS_SYSTEM_V2.md)

---

## 0. Three Strategic Rules That Make 7 Days Achievable

1. **Logical Packing First, Physical DB Merge Later:** Instead of risky 33-schema DB merge surgery during Week 1, immediately delete dead sprawl (`leads-service`, `deals-service`, `quotes-service`, `graphql-gateway`, `router-coprocessor`, phantom Helm/K8s) and pack the surviving stack into a lean **≤16-container / ≤8 GiB RAM** self-hosted compose profile (Redpanda instead of Zookeeper+Kafka; drop OpenSearch/Keycloak). Keep existing green migration chains intact.
2. **Plug-In Frameworks + Flagship Drivers First:**
   - **E-Invoicing:** `TaxComplianceAdapter` + full fixed **Saudi ZATCA Phase 2** + **Egypt ETA v1.0** + **UAE FTA Peppol** contract.
   - **ERP Sync:** Full bi-directional `ErpAdapter` + **2 flagship MENA ERPs (Odoo + Qoyod/Daftra)**; remaining 5 plug into the exact same contract post-Day 7.
   - **AI & Mobile:** Complete `services/agents` governance engine (`VPC_ONLY_AI`, PII proxy, autonomy caps, 1-click undo) + **Top 3 Agents** (WhatsApp Quote, Follow-Up, Data Hygiene) + **Expo React Native Mobile MVP** with offline SQLite sync queue.
3. **Zero-Conflict Swimlane Discipline:** Antigravity and Codex **never touch the same service or directory on the same day**. Every PR stays focused (<1,000 LOC) so CI (~18 min) merges green twice daily.

---

## 1. Day-by-Day Parallel Swimlane Schedule

### Day 1 — Stabilize, Clean & Security Truth
- **Antigravity (`nexus/v2-day1-stabilize`):**
  - Archive 43+ root clutter files (`CURSOR_*`, `CODEX_*`, `*.docx`, `.gate-logs/`, legacy audit reports) into `docs/history/`.
  - Purge leaked `159-65-32-72.sslip.io` from `scripts/crawl-prod.mjs` and `scripts/seed-commission-plan.mjs`.
  - Fix all 9 failures in `scripts/check-internal-token-compare.mjs` (especially raw token compare in `services/finance-service/src/routes/internal-rates.routes.ts`) and wire it into `package.json` + `.github/workflows/ci.yml`.
  - Add blocking `pnpm audit --prod` / Trivy security gate in CI and align `SLA.md`.
  - Fix unverified JWT decode in `services/workflow-service/src/graphql/context.ts`, delete decommissioned `leads-service`, `deals-service`, `quotes-service`, `graphql-gateway`, `router-coprocessor`, and purge phantom `nexus-accounts`/`nexus-contacts` Helm/K8s/`init.sql` remnants.
- **Codex (`nexus/v2-day1-codex-prs-rls-next15`):**
  - Triage, rebase, and merge open bug-fix PRs (`#387`, `#388`, `#186`, `#183`, `#181`, `#55`, `#54`, `#38`).
  - Complete remaining `tenant-suites.yml` batches (moving `auth-service`'s 13 `tenantId` RLS `ENABLE` statements into auth migrations).
  - Upgrade `apps/web` **Next.js 14 → 15** (closing the 5 high CVEs in `docs/SECURITY-EXCEPTIONS.md`).
- **Day 1 Exit Gate:** CI green on `main`, `check-internal-token-compare.mjs` passing in CI, GraphQL & dead services gone, Next 15 passing `build-web` & tests, remaining tenant suites advancing to 100%.

### Day 2 — Truthful Dashboards/Connectors + Lean Topology + Mesh D2 + Fastify 5
- **Antigravity:**
  - Upgrade Fastify 4 → 5 across active services (closing the Fastify high CVE).
  - Create lean self-hosted `docker-compose.v2.yml` (process-packed ≤16 containers / ≤8 GiB RAM, Redpanda, Caddy TLS, PgBouncer tuned + `tenant-scope.ts` `maxWait: 10s` / `timeout: 15s`).
  - Complete **Mesh D2** Ed25519 minter (`packages/service-utils/src/mesh-minter.ts`) + mounted `mesh-jwks.json`.
  - Fix **Executive Dashboard** (`GET /api/v1/intelligence/executive-summary` real aggregates, real Quota targets, drill-down, explicit degraded banners instead of `$0`) + redirect `/reports/builder` + wire **Forecast Submission UI** + `forecast-hierarchy` internal route.
- **Codex:**
  - Fix `services/integration-service/src/services/sync.service.ts` to fail loudly (`CONNECTOR_NOT_IMPLEMENTED`) instead of silent 0 records; wire existing `microsoft-calendar.service.ts`.
  - Fix dead web screens (`/portal/settings`, `/analytics` dead buttons, Deal `StakeholdersTab` full CRUD).
  - Burn down `scripts/event-contract-allowlist.json` (167 → `0`) with closed `contracts/events/` Zod registry + CI-diffed OpenAPI 3.1 check.
- **Day 2 Exit Gate:** 0 launch-blocking CVEs, truthful dashboards/forecasts/connectors, lean stack boots locally, 0 event-contract allowlist gaps.

### Day 3 — Revenue Brain v2 (CPQ, Credit, Margin, Settlement & E-Invoicing)
- **Antigravity (`services/finance-service` — Entities, Tax & Margin):**
  - Add **`LegalEntity`** model + gap-free per-entity legal sequences (`ICV` / invoice numbering).
  - Implement pluggable **`TaxComplianceAdapter`**: rewrite **Saudi ZATCA Phase 2** (single-buffer binary TLV tags 1–9, canonical UBL 2.1 XML hash, XAdES-BES signing, ICV/PIH chain, identical UUID) + **Egypt ETA v1.0** + **UAE FTA Peppol** driver.
  - Replace global `MIN_MARGIN_PCT` with tenant/entity/category/price-book **`MarginRule`** engine + `POST /quotes/simulate` live margin simulator.
- **Codex (`services/finance-service` — Credit & Settlement modules + `crm-service`):**
  - Build **Credit Limit & AR Aging Hold Engine** (`AccountCreditProfile`, `CreditHoldRecord`, exposure check on order/invoice, auto-escalation to `approval-service`).
  - Build **B2B Settlement Engine**: `PaymentSchedule`/`PaymentMilestone` (sum = 100%), wire-transfer `PaymentProof` verification, **Post-Dated Cheques (`PdcInstrument`)** lifecycle (including `BOUNCED` → AR reopen + Credit Hold), **Withholding Tax (`WithholdingTaxRule`)**, and **Subscription Co-Terming / Proration / Auto-Uplift Renewals**.
- **Day 3 Exit Gate:** All commercial domain engines proven with Decimal.js unit + integration tests.

### Day 4 — WhatsApp Quote-to-Pay + Regional Payments + MENA ERP Sync
- **Antigravity (`services/finance-service` payments + `apps/web` Revenue/WhatsApp UI):**
  - Integrate **Moyasar / Tap** payment gateway (payment link generation + HMAC webhook reconciliation) into invoices & `portal/[token]`.
  - Build `apps/web` screens/panels for `LegalEntity`, Credit Holds, Live Margin Preview, Milestones/PDC/WHT, and **"Send Quote via WhatsApp"** on Quote & Deal screens.
- **Codex (`services/comm-service`, `services/crm-service`, `services/integration-service`):**
  - Add **E.164 phone canonicalizer** (`libphonenumber-js`) to contact/lead/WhatsApp matching & dedupe.
  - Build **WhatsApp Business Operational Engine**: 24-hour Meta session window FSM, HSM template sync/picker, opt-in/opt-out ledger, per-tenant WABA routing, auditable **Quote → Hash/OTP Approve → Order → Cleared Invoice + Payment Link** end-to-end.
  - Build **`ErpAdapter`** bi-directional sync + **Odoo + Qoyod/Daftra** drivers (Customer/Invoice push + Payment/AR Aging pull feeding Credit Holds & cash-collected commissions).
- **Day 4 Exit Gate:** Full WhatsApp Quote → Approve → ZATCA/ETA Invoice → Payment Link → ERP sync proven end-to-end.

### Day 5 — Platform Moat, Public REST API & Day-1 Onboarding
- **Antigravity (`services/metadata-service` + `apps/web` Platform UI):**
  - Build **Rollup Summary Fields** engine (`Account`/`Deal` live aggregates).
  - Add **Layout-Breakage Guard** to `promotion.service.ts` and expand promotable types (`customModule`, `rollupField`, `globalSet`, `relatedList`).
  - Build **Sandbox & Promotion UI** (diff, approve, promote, revert) + **Setup Audit Trail UI**.
  - Wire **Custom Modules everywhere**: dynamic `sidebar.tsx`, `modules/[moduleApiName]/[recordId]` detail view, Global Search, Report Builder, Record Sharing & FLS.
- **Codex (`services/integration-service`, `services/auth-service`, `services/data-service`):**
  - Build **Object-Level Public REST API** (`/api/v1/ext/v1/contacts|accounts|deals|leads|activities|tickets|custom-objects|reports`) with cursor pagination, **per-token Redis rate limits**, closed webhook event enum, real `send`/`capture`, and OAuth2 client credentials/auth-code.
  - Wire **Per-Tenant Usage & Entitlement Metering** across modules, workflows, WhatsApp, e-invoicing, AI, and sandboxes.
  - Upgrade **Day-1 CSV Importer** (`/settings/migration`) to include **Deals** + RFC-4180 parsing + 3 B2B vertical starter templates.
- **Day 5 Exit Gate:** Buyer Tests #1, #2, #3, #4 passing end-to-end.

### Day 6 — VPC-Private AI Agents + Offline React Native Field Mobile
- **Antigravity (`services/agents` + `apps/web` Agent UI):**
  - Scaffold `services/agents` with VPC-first OpenAI-compatible gateway (vLLM/Ollama), **`VPC_ONLY_AI` hard policy**, **PII Redaction Proxy**, **Per-Tenant Autonomy Matrix**, and **`AgentActionLog` with 1-click Undo**.
  - Build **Top 3 Grounded Agents** (WhatsApp Quote Agent, Follow-Up Agent, Data Hygiene Agent) calling deterministic engines only—never inventing numbers.
  - Build `apps/web` Agent Drawer, Proposal Approval Inbox, and 1-Click Undo timeline.
- **Codex (`apps/mobile`):**
  - Scaffold **`apps/mobile`** (Expo / React Native + TypeScript): JWT login + workspace switcher, Deals/Accounts/Contacts/Tasks lists & detail, **offline SQLite capture & background sync queue** (visits, notes, photos, voice notes), WhatsApp quick-launch, and push/in-app Discount & Credit Approval inbox.
- **Day 6 Exit Gate:** Grounded reversible AI agents working against VPC/OpenAI-compatible endpoint; Mobile offline→online sync passing tests & Expo build.

### Day 7 — Live Staging Deploy, Full E2E Verification & Sign-Off
- **Antigravity:** Provision & deploy full v2.0 stack to real staging VPS via `scripts/prod/deploy.sh`; run live `tenant-smoke.sh` (Claim 1 PROVEN, Claim 2 REFUTED), rollback drill, and `pg-restore-drill.sh` (`app-connect-probe.sh`); record real p95 latency, RTO/RPO, and release tag.
- **Codex:** Expand & run Playwright functional E2E suite in CI covering all 7 Buyer Tests + k6 smoke load test + final bug fixes.

---

## 2. Ready-to-Paste Prompts for Codex

### Codex Day 1 Prompt (Paste Now — Zero Overlap with Antigravity)
```text
Read docs/WAR_ROOM_7DAY_PLAN.md (Day 1 Codex Swimlane) and docs/architecture/SYSTEM_ARCHITECTURE_V2.md.
Work on branch `nexus/v2-day1-codex-prs-rls-next15` (do NOT touch root markdown/docx files, scripts/check-internal-token-compare.mjs, finance-service/src/routes/internal-rates.routes.ts, workflow-service/src/graphql/context.ts, or delete dead service dirs — Antigravity owns those today).

Execute these 3 deliverables cleanly with green tests:
1. Inspect open GitHub PRs #387, #388, #186, #183, #181, #55, #54, #38: port/merge their clean bug fixes onto this branch (skip any changes to deleted/legacy services).
2. Advance `.github/workflows/tenant-suites.yml` to cover the remaining pending services in `scripts/ci/tenant-suite-pending.txt` (batch 2 through batch 6), including adding `ENABLE ROW LEVEL SECURITY` migrations for auth-service's 13 `tenantId` tables so auth-service passes under `nexus_app` without relying on external apply-rls.sh.
3. Upgrade `apps/web` from Next.js 14.2.5 to Next.js 15.x (fixing any async params/cookies/headers breaking changes) so `pnpm --filter @nexus/web build`, `typecheck`, `lint`, and unit tests all pass cleanly.
Open a PR when green.
```

### Codex Day 2 Prompt (Connectors, Dead UI, Event Contract Burndown)
```text
Read docs/WAR_ROOM_7DAY_PLAN.md (Day 2 Codex Swimlane) and docs/architecture/NERVOUS_SYSTEM_V2.md.
Do NOT touch docker-compose.v2.yml, packages/service-utils/src/mesh-minter.ts, apps/web/src/app/(dashboard)/page.tsx, or forecast screens (Antigravity owns those).

Deliver:
1. Fix `services/integration-service/src/services/sync.service.ts` so every unimplemented connector fails loudly with `CONNECTOR_NOT_IMPLEMENTED` (never 0 records / COMPLETED), and wire the existing `microsoft-calendar.service.ts`.
2. Fix dead UI handlers in `apps/web/src/app/(dashboard)/portal/settings/page.tsx`, `apps/web/src/app/(dashboard)/analytics/page.tsx`, `apps/web/src/app/(dashboard)/contacts/[id]/portal/page.tsx`, and add full Add/Edit/Delete CRUD to Deal `StakeholdersTab` in `apps/web/src/app/(dashboard)/deals/[id]/page.tsx`.
3. Burn down `scripts/event-contract-allowlist.json` from 167 to 0 by consolidating canonical event declarations into `contracts/events/` with a closed Zod enum, and add `scripts/check-openapi-diff.mjs` to CI.
```

### Codex Day 3 Prompt (Credit Holds + B2B Settlement & Co-Terming)
```text
Read docs/architecture/DOMAIN_BRAINS_V2.md (Engines 5 & 6) and docs/WAR_ROOM_7DAY_PLAN.md (Day 3 Codex Swimlane).
Do NOT touch `LegalEntity`, `zatca.ts`/`tax-compliance`, or `MarginRule` files (Antigravity owns those).

Deliver inside modular files in `services/finance-service` + `services/crm-service`:
1. Engine 5 — Credit Limit & AR Aging Hold (`AccountCreditProfile`, `CreditHoldRecord`, exposure check `openAR + pendingOrders + currentDoc > creditLimit` or overdue > maxOverdueDays, auto-dispatch Finance Credit-Hold approval request).
2. Engine 6 — B2B Settlement & Co-Terming: `PaymentSchedule` & `PaymentMilestone` (Decimal sum = 100%), wire-transfer `PaymentProof` verification workflow, `PdcInstrument` (Post-Dated Cheque maturity + `BOUNCED` reopens AR & triggers Credit Hold), `WithholdingTaxRule` & `Invoice.withholdingAmount`, and Subscription Co-Terming / Day-Count Proration / Auto-Uplift Renewal quote generator.
Include full Decimal.js unit tests and integration tests.
```

### Codex Day 4 Prompt (E.164 + WhatsApp Operational Engine + MENA ERP Sync)
```text
Read docs/architecture/NERVOUS_SYSTEM_V2.md (§4 & §5) and docs/WAR_ROOM_7DAY_PLAN.md (Day 4 Codex Swimlane).
Deliver:
1. E.164 phone canonicalizer (`libphonenumber-js`) wired into `services/crm-service` contact/lead writes + deduplication and `services/comm-service` inbound sender resolution.
2. WhatsApp Business Operational Engine in `services/comm-service`: 24-hour Meta session-window FSM (`NoConsent | TemplateOnly | SessionOpen24h | OptedOut`), HSM template sync/selection, opt-in/opt-out ledger, per-tenant WABA routing, and interactive Quote → Hash/OTP Auditable Approval → Order → Cleared Invoice + Payment Link webhook handler.
3. Bi-directional `ErpAdapter` framework in `services/integration-service` with **Odoo** and **Qoyod/Daftra** drivers (outbound Customer/Cleared Invoice/CreditNote push + inbound Payment/AR Aging pull feeding `AccountCreditProfile` & cash-collected commissions).
```

### Codex Day 5 Prompt (Object Public API + Metering + Day-1 Onboarding)
```text
Read docs/architecture/SYSTEM_ARCHITECTURE_V2.md (§4) and docs/WAR_ROOM_7DAY_PLAN.md (Day 5 Codex Swimlane).
Deliver:
1. Expand `services/integration-service` `/api/v1/ext/v1/*` to full CRM & Revenue objects (`contacts`, `accounts`, `deals`, `leads`, `activities`, `tickets`, `custom-objects/:apiName`, `reports`) with cursor pagination, per-token Redis sliding-window rate limits, closed webhook event enum, real execution on `quotes/:id/send` and `invoices/:id/capture`, and OAuth2 client-credentials/auth-code flows.
2. Wire Per-Tenant Usage & Entitlement Metering (`packages/service-utils/src/entitlement.ts`) across custom modules, workflow runs, WhatsApp conversations, e-invoices, AI runs, and sandboxes.
3. Upgrade `apps/web/src/app/(dashboard)/settings/migration/page.tsx` + `services/data-service` to support Deals import, RFC-4180 CSV parsing, deduplication preview, and 3 B2B vertical starter templates.
```

### Codex Day 6 Prompt (Offline React Native Mobile App)
```text
Read docs/nexus-crm-blueprint.md (Layer 4) and docs/WAR_ROOM_7DAY_PLAN.md (Day 6 Codex Swimlane).
Scaffold and build `apps/mobile` (Expo + React Native + TypeScript):
- Auth login + workspace switcher (JWT stored in SecureStore)
- Read/search views for Deals, Accounts, Contacts, Tasks
- Local SQLite offline capture queue for field visits, notes, photos, and voice notes with deterministic background sync + conflict handling
- One-tap WhatsApp deep-link launcher + Quote/Credit Approval inbox with approve/reject actions
- Unit tests for sync queue & conflict resolution + Expo TypeScript check passing.
```
