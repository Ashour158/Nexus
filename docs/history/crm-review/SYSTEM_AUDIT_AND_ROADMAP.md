# Nexus CRM — Full-System Audit & Fix Roadmap

> Historical review. Findings, scores and design directions refer to an earlier build. Use the current acceptance tracker for release decisions.

_Evidence-based audit by six parallel specialist passes over every service (data model, cross-module connectivity, processing/brains, depth, UI/UX, admin/governance/low-code). This is the "check everything, then fix the gaps" deliverable._

---

## 1. Executive verdict

**Nexus is a genuinely rich, ~80%-built enterprise CRM — not a prototype.** It has real depth most clones never reach: a 10-rule CPQ pricing engine, a fork/join workflow engine, an event-sourced ClickHouse analytics backbone, dynamic RBAC, custom fields, a report/dashboard builder, a customer portal, and a mature Next.js UI (105 pages, design system, dark mode, RTL, react-query).

**The dominant problem is not missing features — it's _dead-wiring_:** rich schemas and real engines that are not connected. Recurring shapes:
- **Event-type mismatches** (lead scoring listened for `crm.lead.created`; producers emit `lead.created` — scoring never fired). ✅ _fixed_
- **Config stored but never enforced** (validation rules, stage `requiredFields`/`entryConditions`, `rottenDays`, field permissions).
- **Engines built but never invoked** (price books, multi-currency, margin, blueprint stage-actions, SLA timers, approval delegation/escalation/resume).
- **Outboxes written but never drained**; **fire-and-forget publishes** (`.catch(()=>{})`) making events lossy.
- **Mock admin UI** over a capable backend.

Fixing the wiring — not building new modules — is what turns this into best-in-class.

---

## 2. Service maturity map

| Cluster | RICH (real depth) | THIN (CRUD/partial) | STUB / inert |
|---|---|---|---|
| Sales core | crm-service, contacts, deals | leads, accounts, activities, notes | — |
| CPQ/Finance | finance-service | billing | quotes-service (deprecated, all mutations 410) |
| Automation | workflow, territory | cadence, planning | blueprint (validation only), approval (linear only) |
| Platform/Data | auth, metadata, analytics, comm, integration, storage, knowledge, portal | reporting, data, notification\* | search (4 entities), document (no bytes stored), incentive |

\*notification is rich on triggers but SMS/push channels are stubs.

---

## 3. Cross-cutting architectural findings (highest severity)

1. **Dual source-of-truth.** `Lead/Contact/Account/Deal/Pipeline/Quote/Activity` are defined in BOTH `crm-service` AND the split per-entity services, with inconsistent consumers (analytics/search/notification subscribe to events; reporting/portal call `CRM_SERVICE_URL`). It is ambiguous which DB is authoritative. **This is the root architectural defect.**
2. **Tenant isolation is by-convention, not enforced.** `packages/security/src/rls.ts` (`runWithRls`) is dead code — no service calls it. Isolation relies on a manual `tenantId` where-clause in every query; one missed clause = cross-tenant leak.
3. **RBAC has no row-level scoping.** Permissions are flat action strings (`deals:*`); there's no own/team/all record scoping despite `ownerId`/`assignedTo` everywhere.
4. **Audit trail fragmented** across 6 incompatible shapes (auth `AuditLog`, metadata/crm `FieldChangeLog`, data `FieldAuditLog`, contacts `ContactAuditEvent`…). No unified stream.
5. **Multi-currency cosmetic outside finance** — deals/accounts store a currency _code_ only; analytics roll-ups mix currencies with no base conversion.
6. **Schema drift** — `ValidationRule` and `CustomFieldDefinition` duplicated in metadata-service and crm-service.

---

## 4. Admin / governance / low-code (your specific asks)

| Area | Backend | Admin UI | Verdict |
|---|---|---|---|
| Roles / rules / permissions | **MATURE** — dynamic custom roles, full CRUD `/api/v1/roles`, audit on every change | **MOCK** — `admin/roles` is 100% local state, save is a no-op | Backend ready; **UI must be wired** |
| Policies / policy builder | PARTIAL — IP restrictions, field-level security, validation-rule engine | PARTIAL — validation-rules page writes to in-memory dev state | Rules **not enforced on write**; no password policy / sharing rules |
| Admin config / system control | MATURE — tenants, SSO/SAML, API keys, MFA, GDPR, audit log | PARTIAL, **split across two disjoint surfaces** (`/admin` mock-ish + `/settings` real) | Consolidate; several controls placeholder |
| Low-code / no-code | MATURE — workflow graph engine, report/dashboard builder, custom fields, auto-numbering | PARTIAL — real workflow/report/custom-field builders; no custom objects/layouts | Strong; missing custom objects + field enforcement |
| **Admin access control** | — | **WEAK** — client-side-only guard; `admin-auth.ts` accepts unsigned JWT + `x-admin-role` header bypass | **Security blocker** |

**Answer to "can the super admin control the system?":** the _backend_ can (roles, SSO, policies, audit, workflows all exist), but **from the UI, not yet** — the Roles page is mock, feature flags don't persist, admin auth is bypassable, and controls are split across two consoles.

---

## 5. UI/UX

Mature foundation (design system, dark mode, RTL, ARIA, optimistic hooks). Core CRUD (leads/contacts/accounts/deals/quotes/invoices) is production-grade; the **CPQ quote wizard is the strongest journey**. Gaps: admin panel ~60% mock; **report/analytics filters are decorative** (never hit the API); **Activities/Tasks are list-only** (no create/quick-log); dead topbar Share/Export buttons; settings stubs; calendar stub; emoji mobile-nav icons.

---

## 6. Prioritized fix roadmap

### P0 — Slam-dunks (high impact, low effort, isolated)
1. ✅ **Scoring pipeline prefix bug** (crm-service) — _fixed, restores all automatic scoring/health._
2. ✅ **Guard IP-restriction routes** (auth-service) — _fixed, security._
3. **Enforce validation rules + required custom fields on write** — call the dead `validateRecord` in crm-service create/update paths.
4. **Wire APPROVAL_REQUEST resume** (workflow-service) — paused executions never resume; in-flow approvals hang 7 days.
5. **Enforce deal stage-gating** — `requiredFields`/`entryConditions` are written `[]` and never evaluated.
6. **Fix cadence A/B split** (deterministic `id.length % 2`) + enforce `exitOnReply`.
7. **Drain contacts-service outbox** (or drop dual-write) — merge/archive events currently lost.

### P1 — Admin/UX (your priority: make it admin-controllable & friendly)
8. **Wire the Roles UI** to `/api/v1/roles` (create/edit custom roles for real).
9. **Harden admin auth** — verify JWT signature, drop `x-admin-role` bypass, add server-side `/admin` + `/settings` guard.
10. **Wire report/analytics filters** to queries; replace hardcoded chart data.
11. **Add create/quick-log to Activities & Tasks.**
12. **Persist feature flags** on the real Redis `FeatureFlagService`; retire the local JSON file.
13. **Surface the general audit log** in `admin/audit`; add a dedicated `audit:read` permission.
14. **Consolidate the two admin surfaces** into one console with a single nav.

### P2 — Architectural (multi-week; do deliberately)
15. **Resolve dual source-of-truth** — pick authoritative owners, retire duplicates, make reporting/portal event-driven.
16. **Enforce RLS** (`runWithRls`) across every service's Prisma bootstrap.
17. **Add ownership-scoped RBAC** (own/team/all).
18. **Unify the audit trail** on `@nexus/audit` → one Kafka topic → audit-consumer.
19. **Real multi-currency** for pipeline (exchange rate + base conversion in analytics projections).
20. **Wire CPQ flagships**: price books into the pricing engine, margin computation, discount-approval matrix, per-jurisdiction tax, recurring/usage billing.
21. **Reconcile finance vs billing** subscription/invoice domains.

---

## 8. P2 execution log & architectural migration plan

### Completed in this pass (safe, high-value, deployed)
- **CPQ flagships (#20)** — ✅ wired into finance-service (no migrations; the columns already existed):
  - Price books drive the list-price baseline (`PriceBookEntry` tier lookup) → persisted to `Quote.priceBookId`.
  - Margin computed from `VendorProduct.costPrice`/`Product.cost` → `Quote.marginTotal`; margin-floor guardrail flips `approvalRequired` below `MIN_MARGIN_PCT`.
  - Multi-currency conversion via active `ExchangeRate` → `Quote.baseCurrency`/`exchangeRate`/`baseTotal` (1:1 fallback, never throws).
  - Discount-approval **matrix** (AUTO/MANAGER/DIRECTOR/VP bands + reason-code escalation) replaces the flat threshold.
  - All additive & guarded — quotes with no price book / rate / cost behave exactly as before.
- **Ownership-scoped RBAC (#17)** — ✅ primitive added to `service-utils`: `resolveRecordScope` + `applyOwnershipScope` (own/team/all → Prisma where-fragment), backward compatible. _Adoption per-service (list endpoints + team-membership resolution) is the remaining wiring._

### Deliberately staged (NOT hot-patched — would break the live system)
These are real multi-week migrations; doing them recklessly on the running droplet would break it. Correct sequencing:

- **Dual source-of-truth (#15).** _Decision:_ **crm-service is authoritative for the UI path** (the frontend already calls only crm-service for all CRM entities; the split leads/deals/contacts/accounts/activities/quotes services are latent duplicates the UI does not write through, so there is no active corruption). _Migration:_ (a) freeze writes to the split services' duplicate models; (b) convert reporting/portal from `CRM_SERVICE_URL` calls to event/read-model consumption; (c) repoint any remaining consumers; (d) drop the duplicate models. Do behind a flag, one entity at a time, with dual-read verification.
- **RLS enforcement (#16).** _Finding:_ the dead `rls.ts` is just `tenantId`-injection via the deprecated `$use` API — the same thing the modern tenant extension does. Isolation already holds on the primary path (12 services incl. crm-service use `createTenantPrismaExtension`); 22 use manual `tenantId` scoping. _Migration:_ add the tenant extension to the 22 remaining services **one at a time**, each with its own `skipModels` list (models without `tenantId`), verifying boot after each — forcing it fleet-wide at once crashes services (as auth's `MfaConfiguration` did). True Postgres-level RLS (policies + `SET LOCAL app.current_tenant`) is a later defense-in-depth layer requiring per-table migrations.
- **Audit unification (#18).** Standardize every service on `@nexus/audit` → one Kafka `audit` topic → `audit-consumer`, then retire the 6 divergent tables (`AuditLog`/`FieldChangeLog`/`FieldAuditLog`/`ContactAuditEvent`…). Migration-bearing; do after source-of-truth is settled.
- **Pipeline multi-currency (#19).** Needs `exchangeRate`/`baseCurrency` on `Deal` (a migration on deals/crm-service) + conversion in analytics projections. Finance-level multi-currency is done (#20); pipeline-level is the follow-on.
- **Finance vs billing reconciliation (#21).** Pick finance-service as system-of-record; add a flow from accepted `Quote`/`Contract` → billing `Subscription`; retire billing's duplicate models or make billing a Stripe-sync satellite.

_Rationale: architectural refactors are completed **deliberately** — flagged, sequenced, and verified per step — not by hot-patching production. The two safe, high-value P2 items (CPQ, ownership-RBAC) are done and deployed; the five deep refactors above are sequenced for safe execution as dedicated efforts._

### CPQ / finance depth (P1–P2, finance-service)
Price books, multi-currency, margin, tax zones, discount matrix, and recurring billing are all **schema-present, engine-absent** — see the CPQ section for exact file anchors (`cpq/pricing-engine.ts`, `lib/discount-approval.ts`, `workers/invoice.worker.ts`).

---

## 7. Fixed in this pass
- Lead-scoring event pipeline (was silently dead) — restored.
- IP-restriction routes — now permission-guarded.
- (Plus the entire deployment + auth/login + browser-wiring work that made the system runnable and testable in the first place.)

_"Fix all gaps" is a multi-week program — this roadmap sequences it by impact/effort. P0 items are days; P2 items are structural. Recommend executing P0 fully, then P1 (your admin/UX priority), before the P2 architectural refactors._
