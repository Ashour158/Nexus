# Nexus Revival & Execution Plan (v2.0)

**Version:** 2.0 (Updated 16 December 2026 — aligned with Blueprint v2.0 & Architecture Suite)  
**Verified Baseline:** `main` at `21ba2de` (PR #386)  
**Companion Specifications:**
- [docs/nexus-crm-blueprint.md](./nexus-crm-blueprint.md) — Product & Commercial Blueprint v2.0
- [docs/architecture/SYSTEM_ARCHITECTURE_V2.md](./architecture/SYSTEM_ARCHITECTURE_V2.md) — 10 Bounded Contexts & Topology
- [docs/architecture/DOMAIN_BRAINS_V2.md](./architecture/DOMAIN_BRAINS_V2.md) — `@nexus/domain-core` & 12+1 Engines
- [docs/architecture/NERVOUS_SYSTEM_V2.md](./architecture/NERVOUS_SYSTEM_V2.md) — Events, Outbox, Projections, WhatsApp, ERP & CI Gates

---

## 1. Where We Stand (`21ba2de` vs. Dec 10 Plan)

Significant foundational progress landed between Dec 10 and Dec 16:
- **Done:** CI is green on `main`; 30/33 Prisma services wire `createTenantScopedClient`; `sharing.ts` is fail-closed; `pg-restore-drill.sh` includes PR #132 `app-connect-probe.sh`; `migration-replay-gate.sh` allowlist is `0`; Caddy TLS + loopback-only bindings are configured; Deal Room & Buying Committee UIs are built; `accounts-service` & `contacts-service` directories are removed.
- **Still Open (Why v2.0 Resets Execution):** Still **50 active prod containers (24.62 GiB RAM limits)** and **36 DBs**; 0 real host deploys; 20/28 DB services pending in `tenant-suites.yml`; `check-internal-token-compare.mjs` un-wired from CI and failing (9 errors); `pnpm audit` missing from CI; 2 launch-blocking CVEs (Next 14 & Fastify 4); no root `LICENSE`; 43+ root clutter files; 2 scripts still leaking `159-65-32-72.sslip.io`; 167 event-contract gaps suppressed in allowlist; 14 open PRs carrying unmerged fixes; ZATCA Phase 2 broken for live clearance; executive dashboard & connector trust bugs; zero consolidation; zero AI/mobile.

---

## 2. Target Repository & Service Structure

See [SYSTEM_ARCHITECTURE_V2.md](./architecture/SYSTEM_ARCHITECTURE_V2.md) for the full 37 → 10 consolidation matrix.

```text
apps/
  web/                    Next.js 15 app (English-first; i18n-ready for Wave 4 Arabic/RTL)
  mobile/                 React Native / Expo offline field app (Wave 3)
services/
  identity/               Auth, roles, SSO/SCIM, API keys, usage/entitlement metering
  platform/               Metadata, formulas, rollups, layouts, sandbox/promotions, sharing/FLS, audit
  customer/               Accounts, contacts, buying committees, activities, notes, E.164 dedupe
  revenue/                Leads, deals, CPQ, margin/credit holds, LegalEntity, milestones/PDC/WHT,
                          co-terming, TaxComplianceAdapter (ZATCA/ETA/FTA), invoices, commissions
  automation/             Workflows, N-of-M approvals, blueprints, cadences, territories, campaigns
  engagement/             WhatsApp WABA engine (24h window/approve-pay), email sync, inbox, notify, realtime
  intelligence/           ClickHouse projections, reports, executive KPIs, forecasts, Meilisearch, import/export
  service/                Tickets, SLAs, KB, CSAT, Customer Portal, Deal Rooms
  content/                Documents/PDF, S3 storage, e-sign, Object Public REST API, webhooks, MENA ERP sync
  agents/                 VPC-private LLM gateway, PII proxy, autonomy caps, 1-click undo (Wave 3)
packages/
  domain-core/            ExecutionContext, BusinessUseCase, DomainResult, DomainError
  ...                     security, service-utils, outbox, kafka, cache, queue, audit, validation, shared-types, testing
contracts/
  events/                 Closed versioned event catalog + Zod schemas (0 allowlist gaps)
  openapi/                Generated, CI-diffed OpenAPI 3.1 (internal + public/v1.yaml)
docs/
  nexus-crm-blueprint.md  Blueprint v2.0
  architecture/           SYSTEM_ARCHITECTURE_V2, DOMAIN_BRAINS_V2, NERVOUS_SYSTEM_V2, CANONICAL_ARCHITECTURE
  runbooks/               Operational & DR runbooks
  history/                Archived CURSOR_*, CODEX_*, and historical .docx gap analyses
```

---

## 3. Master Execution Waves (Waves 0–4)

Each wave is independently shippable. **Sequencing rule:** Wave 1 consolidation completes *before* Wave 2 cross-cutting expansions and Wave 3 AI/Mobile so new capabilities never pay a 37-service tax.

| Wave | Outcome | Concrete Deliverables & Exit Criteria | Effort |
|---|---|---|---|
| **Wave 0: Stabilize, Clean & Prove Live** | Zero trust/security leaks, truthful dashboards/connectors, first proven live host | • Add root `LICENSE` (or set repo private); move 43+ `CURSOR_*`/`CODEX_*`/`*.docx`/`.gate-logs` to `docs/history/`; remove `159-65-32-72.sslip.io` from scripts.<br>• Delete `leads-service`, `deals-service`, `quotes-service` dirs and phantom `nexus-accounts`/`nexus-contacts` Helm/K8s/init.sql remnants.<br>• Wire `check-internal-token-compare.mjs` into CI and fix all 9 failures (incl. `finance-service/internal-rates.routes.ts`); add blocking `pnpm audit --prod` / Trivy gate; upgrade **Next.js 14 → 15** and **Fastify 4 → 5**.<br>• Triage & merge open bug-fix PRs (`#387`, `#388`, `#186`, `#183`, `#181`, `#189`, `#55`, `#54`, `#38`).<br>• Complete remaining 20 services in `tenant-suites.yml` (move `auth-service` 13 `tenantId` RLS statements into auth migrations).<br>• Fix Executive Dashboard (`limit: 100`, `1.05×` fake target, `$0` error tiles, drill-down), redirect dead `/reports/builder`, fix dead `/portal/settings` & `/analytics` buttons, wire Forecast Submission UI + `forecast-hierarchy` internal route, make unimplemented connectors fail loudly in `sync.service.ts`.<br>• Provision 1 real staging host; run `deploy.sh`, `tenant-smoke.sh` (Claim 1 & 2), rollback drill, and `pg-restore-drill.sh` (`app-connect-probe.sh`). | 1–2 weeks |
| **Wave 1: Consolidate Architecture, Brain & Nervous System** | 10 bounded contexts, ≤10 DBs, REST-only OpenAPI 3.1, Mesh D2, 0 event-contract gaps | • Merge 37 services → 10 contexts (one context per PR series; compatibility edge routes for one cycle).<br>• Retire `graphql-gateway`, `router-coprocessor`, and all 27 GraphQL subgraphs.<br>• Standardize single REST edge + CI-diffed OpenAPI 3.1 (`contracts/openapi/`).<br>• Break up 3,373-LOC `commercial-records.use-case.ts` into `@nexus/domain-core` single-action use cases.<br>• Tune PgBouncer + `tenant-scope.ts` (`maxWait: 10s`, `timeout: 15s`) + composite `(tenantId, ...)` indexes.<br>• Burn down `scripts/event-contract-allowlist.json` from 167 → **`0`**; close webhook event enum.<br>• Complete Mesh D2 minter + mounted `mesh-jwks.json`; retire static `INTERNAL_SERVICE_TOKEN`.<br>• Single-host prod compose runs in ≤18 containers / ≤8 GiB RAM baseline (replace Zookeeper+Kafka with Redpanda; drop unused OpenSearch/Keycloak overhead). | 4–6 weeks |
| **Wave 2: Regulated Revenue Depth, WhatsApp Engine & Platform Moat** | All commercial, compliance, WhatsApp, ERP, and platform differentiators live (English-first) | • **`LegalEntity`** multi-subsidiary model + pluggable **`TaxComplianceAdapter`**: rewrite Saudi **ZATCA Phase 2** (fixed single-buffer TLV tags 1–9, canonical UBL 2.1 hash, XAdES-BES, ICV/PIH), add **Egypt ETA v1.0** and **UAE FTA/Peppol**.<br>• **Credit Holds & AR Aging Engine** enforcing `Account.creditLimit` + overdue blocks via `approval-service`.<br>• **Tenant/Category Margin Guardrails** + live rep margin simulator.<br>• **B2B Settlement Engine:** Milestones/installments, wire proofs, Post-Dated Cheques (PDCs), Withholding Tax (WHT), Subscription Co-Terming/Proration & Auto-Uplift Renewals.<br>• **Regional Payments:** Moyasar / Tap (Mada/Apple Pay/cards) + Stripe.<br>• **WhatsApp Operational Engine:** 24-hour Meta session window FSM, HSM templates, opt-in ledger, E.164 sender matching, auditable Quote → Hash/OTP Approve → Invoice + Payment Link end-to-end.<br>• **MENA ERP Bi-Directional Sync:** Odoo, Qoyod, Daftra, Wafeq, Zoho Books, SAP B1, Dynamics 365 BC.<br>• **Platform Moat:** Custom modules in sidebar/detail/search/reports/sharing/FLS/promotions; **Rollup Summary Fields**; **Sandbox & Promotion UI** with **layout-breakage guard** + **Setup Audit Trail**; **Object-Level Public REST API** (`contacts`, `accounts`, `deals`, `leads`, `activities`, `tickets`, `custom-objects`) + per-token Redis rate limits + OAuth2; unified CSV importer (incl. deals) + 3 starter templates; **Per-Tenant Usage & Entitlement Metering**. | 6–8 weeks |
| **Wave 3: VPC-Private AI Agents & Offline Field Mobile** | Grounded, reversible private agents + offline React Native field app | • Stand up `services/agents` with VPC-first OpenAI-compatible gateway (vLLM/Ollama), `VPC_ONLY_AI` hard egress policy, PII Redaction Proxy, Per-Tenant Autonomy Matrix, and `AgentActionLog` with 1-click undo.<br>• Ship top 5 agents in order: (1) WhatsApp/Email Quote Agent, (2) Follow-Up Agent, (3) Data Hygiene Agent, (4) Forecast & Revenue Risk Agent, (5) Voice-Note & Call Capture Agent (English first).<br>• Build `apps/mobile` (React Native / Expo) with local SQLite offline capture queue (visits, notes, photos, voice notes, WhatsApp quick-launch, push approvals). | 8–12 weeks |
| **Wave 4: Later Stage — Arabic & Internationalization** | Full Arabic-first MENA UX & search without delaying v2 launch | • Wire `useT()` across all web & portal screens (ESLint guard against hardcoded strings).<br>• Load Arabic typography (`IBM Plex Sans Arabic` / `Cairo`), replace physical `ml-/mr-/text-left/text-right` classes with logical CSS, unlock Arabic/RTL on Customer Portal.<br>• Roll out Hijri `DualDateDisplay` and tenant Sun–Thu working-week defaults.<br>• Plug Arabic linguistic normalizer (Alef/Ta-Marbuta/Yeh/Tashkeel/numerals) into Engine 12 & Meilisearch, and enable Arabic-dialect voice-note/agent support. | Post-Launch |

---

## 4. Security & Hygiene Pre-Flight Checklist (Must Clear in Wave 0)

| # | Issue (Verified at `21ba2de`) | Location | Fix |
|---|---|---|---|
| 1 | No `LICENSE` on public GitHub repo | Repo root | Add chosen license (e.g., AGPL-3.0 / BSL) or switch repo to private |
| 2 | 43+ root prompt/audit/docx files | `CURSOR_*.md`, `CODEX_*.md`, `*.docx`, `.gate-logs/` | Move to `docs/history/` (or private archive) |
| 3 | Live/historical prod IP committed | `scripts/crawl-prod.mjs:25`, `scripts/seed-commission-plan.mjs:12` | Replace with required env var; rotate host if live |
| 4 | Internal token guard broken & un-wired | `scripts/check-internal-token-compare.mjs`, `finance-service/src/routes/internal-rates.routes.ts` | Fix all 9 findings (incl. raw token compare) and wire as required CI job |
| 5 | 2 launch-blocking CVEs + missing `pnpm audit` in CI | `docs/SECURITY-EXCEPTIONS.md`, `.github/workflows/ci.yml` | Upgrade Next 14→15 & Fastify 4→5; add blocking `pnpm audit --prod` / Trivy exit-code 1 in CI |
| 6 | Unverified GraphQL JWT decode | `services/workflow-service/src/graphql/context.ts:13` | Patch immediately (and retire all GraphQL in Wave 1) |
| 7 | `.sops.yaml` uninitialized | `.sops.yaml` | Populate real age public key before provisioning staging/prod |
| 8 | Stale `SLA.md` dead link & claims | `SLA.md:87,91,101` | Remove dead link; sync service count and RLS status with reality |
| 9 | Unmerged bug-fix PRs | GitHub PRs `#387`, `#388`, `#186`, `#183`, `#181`, `#189`, `#55`, `#54`, `#38` | Review, rebase, and merge or close cleanly |
