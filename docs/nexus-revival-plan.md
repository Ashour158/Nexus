# Nexus Revival Plan

Structure, sequence and hygiene. Companion to `docs/nexus-crm-blueprint.md`.
Prepared 10 December 2026. Everything here is measured against the repo at main (`3e939cb`) and the unmerged branch `fix/local-boot` (`5bd10d9`).

---

## Part 3: Target repository and service structure

### The problem with the current shape

38 live service directories, 33 Prisma schemas, roughly 30 databases, 49 compose services, 35 image builds, one droplet. Two of the directories are empty with a `DEPRECATED.md` inside. Three services are under 800 lines. The core entities are re-declared across services (`OutboxMessage` appears in 30 schemas, `Deal` in 3), which is why the same concept can drift between services.

For a team of this size and a customer of 50 seats, that shape costs more than it buys. The operational surface is the single biggest reason a technical buyer walks away, and it is also why the product feels incoherent even where the features exist.

### Target shape: 10 bounded contexts

| Context | Absorbs | Owns |
|---|---|---|
| **identity** | `auth-service`, `packages/security` | tenant, user, role, session, SSO, MFA, IP rules, API keys |
| **platform** | `metadata-service`, `packages/feature-flags`, `graphql-gateway` (retired), new environments module | custom modules, custom fields, layouts, validation rules, related lists, translations, field permissions, sharing rules, sandbox and promotion |
| **customer** | `crm-service`, `leads-service`, `activities-service`, `notes-service`; delete `accounts-service` and `contacts-service` directories | account, contact, lead, activity, note, relationship graph |
| **revenue** | `finance-service`, `deals-service`, `quotes-service`, `billing-service`, `incentive-service` | deal, quote, CPQ waterfall, order, invoice, payment, credit note, contract, commission, ZATCA |
| **automation** | `workflow-service`, `approval-service`, `blueprint-service`, `cadence-service`, `territory-service`, `campaign-service`, `router-coprocessor` | rules, processes, approvals, sequences, routing, campaigns |
| **engagement** | `comm-service`, `email-sync-service`, `notification-service`, `realtime-service`, `chatbot-service` | email, WhatsApp, SMS, notifications, presence, chat |
| **intelligence** | `analytics-service`, `reporting-service`, `planning-service`, `search-service`, `data-service` | warehouse, reports, forecasts, quotas, search, import and export |
| **service** | `ticket-service`, `knowledge-service`, `portal-service` | cases, SLA, escalation, knowledge base, customer portal |
| **content** | `document-service`, `storage-service`, `integration-service` | files, documents, e-sign, integrations, webhooks |
| **agents** (new) | nothing today | agent runtime, tool registry, guardrails, approval gates, action audit |

Kept as infrastructure rather than services: `outbox-relay`, `audit-consumer` (folded into `platform` and `engagement` respectively as background workers), plus `packages/kafka`, `outbox`, `queue`, `cache`, `audit`, `cqrs`, `domain-core`, `validation`, `service-utils`, `shared-types`, `testing`.

### Target tree

```
apps/
  web/                    Next.js app (exists)
  mobile/                 React Native, offline-capable (new)
services/
  identity/  platform/  customer/  revenue/  automation/
  engagement/  intelligence/  service/  content/  agents/
packages/                 shared libraries (unchanged, minus feature-flags moved into platform)
contracts/                event contracts, OpenAPI source, generated SDK types
docs/
  blueprint/              the product documents
  runbooks/               operational runbooks
  history/                the CURSOR_/CODEX_ prompts, audits and gap analyses
  openapi/                generated, committed, diffable
```

### The moves, concretely

1. **Delete the dead directories.** `services/accounts-service`, `services/contacts-service` (both empty apart from `DEPRECATED.md`). One commit.
2. **Merge the small into the adjacent.** `router-coprocessor` (241 lines) into `automation`. `notes-service` (759) into `customer`. `audit-consumer` (726) becomes a worker inside `platform`. `graphql-gateway` (83) is deleted; its consumers move to REST.
3. **Merge by domain, one context per pull request,** keeping the old HTTP route as a thin proxy inside the new context for one release, so nothing breaks mid-migration.
4. **One database per context.** Ten databases instead of thirty. The Prisma schemas become ten, and the duplicated `OutboxMessage` declaration becomes one shared table per context.
5. **One API surface.** Generate OpenAPI 3.1 from the route schemas, commit it, diff it in CI, and fail the build on an accidental breaking change. Publish a typed client from the same source.
6. **One edge.** A single gateway process in front, replacing the current per-service exposure and the `/bff` proxy layer in the web app.
7. **Contracts directory.** `services/*/events` today are discovered by a script. Move the contract source to `contracts/` so it is reviewable in one place, and keep `scripts/check-event-contracts.mjs` as the guard.
8. **Docs history.** Move the 30-odd `CURSOR_*.md` and `CODEX_*.md` files, the nine Word documents and the two `~$` lock files into `docs/history/`. They are the record of how the product was built; they should not be the first thing a visitor sees.

**Sequencing rule:** the consolidation runs in parallel with nothing else. It touches every service, so it must not race a feature phase.

---

## Part 4: Phased execution plan

Each phase is independently shippable. Nothing in phases 0 to 7 depends on the agent work, and the agent work does not start until the platform layer it needs exists.

| Phase | Outcome | Exit criteria | Effort |
|---|---|---|---|
| **0. Hygiene** | The repo stops embarrassing itself | CI green on main; the two unloadable workflows gone; droplet IPs removed from history and working tree; LICENSE added; SECURITY.md added; prompt files and Word docs moved to `docs/history/`; `.gitignore` covers the `~$` files | 2 to 3 days |
| **1. Land the stranded work** | The 49 unmerged commits on `fix/local-boot` are on main | Event docs regenerated, the MSW unhandled error in `apps/web/src/lib/api-client.test.ts` fixed, branch merged, main green with the docker build passing | 2 days |
| **2. Consolidate** | 10 contexts, 10 databases, one edge, one API surface | Every service merged into its context; one database per context; OpenAPI generated, committed and guarded in CI; no behaviour change in the 774 tests | 4 to 6 weeks |
| **3. Environments** | Sandbox and promotion as a product feature | A tenant can be cloned to a sandbox, configuration diffed, promoted with a review, and rolled back; the admin console shows "what is different about my org" | 3 weeks |
| **4. Onboarding** | First value in a day | Spreadsheet import with field mapping and dedupe; three industry templates; a guided setup that produces a working pipeline, dashboards and a quote template; measured against a real 50-seat import | 3 weeks |
| **5. Mobile** | Field sales on a phone | React Native app with offline capture for activities, notes, photos and voice; queue and sync with conflict resolution; push notifications; read and log first, edit second | 5 weeks |
| **6. Arabic and WhatsApp end to end** | The wedge, working | RTL layouts, Arabic PDF quotes, Arabic search, Hijri and working-week calendars; a customer receives a quote on WhatsApp, approves it, and pays, with the approval recorded and the document archived; WhatsApp Business templates approved | 4 weeks |
| **7. Trust surface** | A buyer's technical review passes | Backup and restore as a feature with a tested restore; data residency documented; upgrade path proven with a customisation surviving a version bump; published security posture and data-flow diagram; SSO with SCIM | 3 weeks |
| **8. Agents** | AI that does work | Agent runtime with a tool registry, per-tenant policy, approval gates on every write, and an action audit; then follow-up, quote, data hygiene, forecast and onboarding agents in that order; every agent grounded in the record and unable to invent a number | 6 to 8 weeks |
| **9. Depth** | The P1 gaps that lose deals | Telephony with recording and transcription; data enrichment providers; shared inbox with threading; campaign execution and attribution; service routing and CSAT | 6 weeks, parallelisable |
| **10. Not now** | Marketplace, SDK for third parties, BI suite, marketing suite | Deferred until there are paying customers asking for them by name | not scheduled |

### Why agents come last

Three reasons, and they are the same reason.

The agent layer needs the platform layer: tools per operation, a permission model to inherit, an audit trail to write to, and a sandbox to test in. Built first, it would be a chatbot bolted onto 38 services.

The agent layer needs the data model to be coherent. An agent that reads a `Deal` from three services with three schemas will produce confident nonsense.

And the agent layer is the thing you demo to sell the product. It should land when the product around it can be operated, not before.

### What phase 8 must not become

The rule from the blueprint holds: the agent never invents the number. The pricing engine produces the price, the forecast engine produces the forecast, the allocator produces the split. The agent explains, selects and adjusts within limits it was given, and every write it makes is attributable and reversible.

---

## Part 5: Security and hygiene

### What is already good, so this list is proportionate

No secret is committed to the repository. I checked every `.env` ever added (all `.env.example`), every private-key and token pattern in the full history (one hit, a `change-me` placeholder), and every hardcoded credential pattern in the TypeScript source (none). Dependency advisories are managed deliberately: `pnpm.overrides` pin the patchable ones and `docs/SECURITY-EXCEPTIONS.md` documents the five that are not, each with a mitigation and an exit plan. There is an audit consumer, field history, row-level tenant scoping, SSO, MFA and IP restrictions in the code.

That is better hygiene than most repos this size. The problems below are specific, not systemic.

### Must fix before the repo stays public

| # | Issue | Where | Why it matters | Fix |
|---|---|---|---|---|
| 1 | Production droplet IPs committed | `GO_LIVE_CHECKLIST.md:4,76`, `PRODUCTION.md:27`, `docs/runbooks/DISASTER_RECOVERY.md:250`, `CODEX_BRIEF_3_RESILIENCE_EDGE.md:5` (`64.225.27.128`, `159.65.32.72`) | A live target, published. `GO_LIVE_CHECKLIST` also states the app is served HTTP-only at `http://64.225.27.128:3100`, so the target is not even behind TLS | Remove from the working tree, rewrite the history for those four files, rotate the host, put TLS in front, and put the hostnames in a secret or a private runbook |
| 2 | No LICENSE file | repo root | Public with no licence means legally nobody can use, fork or contribute to it, which contradicts the open-source ambition in `NEXUS_BEYOND_SALESFORCE.md` | Choose one (AGPL-3.0 if the intent is open core, or a source-available licence if not) and add it |
| 3 | No SECURITY.md | repo root | No way to report a vulnerability privately on a public repo | Add one with a contact and a response commitment |
| 4 | Five accepted advisories, one of them critical | `docs/SECURITY-EXCEPTIONS.md` | The Next.js entry defers a fix for SSRF and middleware-bypass advisories to "before commercial launch". That is a launch blocker, not an exception | Do the Next 14 to 15 and Fastify 4 to 5 migrations inside phase 2, while the services are already being touched |
| 5 | No dependency update automation | `.github/` | The repo is five months stale; the drift compounds | Add Dependabot or Renovate, grouped, with the security job as the gate |
| 6 | Commercial documents in a public repo | `NEXUS_Sales_Discovery_Session.docx`, `NEXUS_Sales_Team_Feedback.docx`, four gap analyses, two `~$` Word lock files | Customer discovery material and internal assessments, published | Move to a private location and purge from history, or make the repo private until the licence and the split are decided |
| 7 | CI fallback JWT secret is a literal in a public workflow | `.github/workflows/ci.yml` | `secrets.CI_JWT_SECRET || 'test-jwt-placeholder-...'`. Harmless today because it only signs test tokens, but it is a habit that becomes a breach the day a workflow reuses it | Use a per-run generated value, not a constant |
| 8 | Two dead service directories | `services/accounts-service`, `services/contacts-service` | Reads as unfinished work to anyone browsing | Delete |

### Should fix in phase 0 or 2

9. **Branch protection.** Main should require the CI gate to pass. It is currently possible to merge with it red, which is how `main` ended up never green.
10. **No `docs/openapi`.** Publish the API contract; it is also the input to the SDK and to partner integration.
11. **Rotation plan for the ZATCA and payment credentials** is not documented. Add a secrets inventory to `docs/SECRETS.md` that says where each secret lives and how it rotates.
12. **Backup and restore are runbooks, not features.** Prove a restore in phase 7 and publish the result.
13. **Tenant isolation tests.** Row-level scoping is present; a test that proves cross-tenant reads fail should be in the suite, not assumed.

### Deliberately not on this list

Rewriting git history wholesale, moving to a monorepo tool change, and adding a secrets manager. Each is defensible, none is urgent, and all three would slow the phases that matter.

---

## Appendix: what I checked

- Every `.env` file ever added to the repo, by path, across all branches: only `.env.example` files.
- Full-history pattern scan for private keys, AWS keys, GitHub tokens, OpenAI-style keys and Slack tokens: one hit, a `change-me` placeholder in an example key.
- Hardcoded credential patterns across `services/`, `packages/`, `apps/` TypeScript source: none.
- Presence of `LICENSE`, `SECURITY.md`, Dependabot configuration, `CODEOWNERS`: `CODEOWNERS` present, the other three absent.
- Service and package inventory by line count, Prisma model inventory, route and page inventory, and capability probes for AI, mobile, sandbox, marketplace, e-signature, ZATCA, WhatsApp, telephony and enrichment.
