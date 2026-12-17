# Nexus CRM Deep Service, Engine, and Ledger Audit

> Historical review. Findings, scores and design directions refer to an earlier build. Use the current acceptance tracker for release decisions.

**Date:** 19 July 2026
**Environment** [host omitted]
**Mode:** Authenticated black-box, non-destructive browser and API testing
**Verdict:** **NO-GO — materially improved reliability, unresolved business-state integrity**

## Executive result

This build is substantially more stable than the previous audit. Twenty representative APIs were called in three consecutive rounds and nearly all returned stable 200 responses. Leads, deals, pipelines, invoices, orders, products, workflows, approvals, notifications, saved search, analytics, and reporting APIs all responded consistently during that probe. The only deterministic failure in that set was global search, which returned HTTP 404.

The deeper business-logic audit nevertheless found a release-blocking state-model defect: every deal is stored as `OPEN`, including two deals in the Closed Won stage and two in Closed Lost. These records have no actual close date. Different engines interpret different fields, so the funnel reports two wins/two losses while Win/Loss reports none, performance treats the entire open pipeline as revenue, and commissions have no statements.

Finance arithmetic and quote-to-cash linkage are notably stronger: quote, order, invoice, discount, tax, payment, and source-link totals reconciled for sampled records.

## Methodology

- Repeated authenticated service calls across analytics, CRM, finance, incentive, workflow, approval, notification, and search
- UI route and existing-record inspection
- Cross-service reconciliation of deal, stage, forecast, funnel, Win/Loss, quote, order, invoice, and commission data
- State-machine and invariant checks
- Builder/engine depth inspection without activating external side effects
- No account/API-key creation, external messaging, destructive mutation, password/MFA changes, or privacy submissions

## Service score scale

- **5 — Production-depth:** stable, coherent business invariants, observable failure/recovery
- **4 — Strong:** main logic works; limited evidence gaps
- **3 — Functional:** useful depth, but important lifecycle or observability gaps
- **2 — Partial:** shell or happy path exists; core logic is inconsistent
- **1 — Broken:** primary workflow fails or produces unsafe results

## Cross-service P0: deal lifecycle has two competing sources of truth

All 15 sampled deals had `status: OPEN`. Four of them occupied terminal stages:

- Two in `Closed Won`, probability 100%, forecast category `CLOSED`
- Two in `Closed Lost`, probability 0%, forecast category `OMITTED`
- All four had `actualCloseDate: null`

Consequences:

- Funnel engine: 15 total, 2 won, 2 lost, 13.3% conversion
- Win/Loss engine: 0 total, 0 won, 0 lost
- Performance snapshot: $3,737,000 “totalRevenue,” exactly equal to the sum of all 15 open deal amounts
- Commission statements: empty
- Forecast includes terminal-stage records using probability/forecast category

This is not a visualization defect. It is a domain-model and event-propagation failure.

**Required invariant**

Moving into a won/lost terminal stage must atomically or idempotently:

1. set canonical outcome/status,
2. set actual close timestamp,
3. persist close/loss reason where required,
4. set probability and forecast category,
5. append immutable deal-history event,
6. publish one versioned `deal.won` or `deal.lost` event,
7. update snapshots/read models,
8. trigger commission/renewal/order logic once,
9. remain safe under duplicate delivery and retry.

Add a database constraint or reconciliation job that rejects/repairs terminal-stage + open-status combinations.

## Analytics and reporting — score 1/5

### Stable transport, incoherent semantics

Repeated calls became stable, but the outputs disagree:

- Performance: 15 deals, $3.737M revenue, $249,133.33 average, 0% win rate
- Funnel: 15 deals, 2 won, 2 lost
- Win/Loss: zero deals
- Reporting Workspace: no saved reports
- Competitors and leaderboard: empty
- Global search for the known “Larkspur” record: HTTP 404 with an empty hit body

The performance endpoint declares `source: snapshot`, indicating a read model that is not aligned with transactional outcome state.

**Required remediation**

- Define canonical metric contracts: bookings, pipeline, weighted pipeline, recognized revenue, invoiced, collected, won amount
- Never label open pipeline amount as revenue
- Version snapshot schemas and store source-event watermark/freshness
- Rebuild projections after fixing deal state
- Add reconciliation tests from source deals to funnel, forecast, Win/Loss, leaderboard, commission, and dashboard
- Treat 404 search responses as an endpoint defect; a valid empty search should return 200

## CRM and pipeline — score 2/5

Positive:

- 15 deals and a populated lead dataset were retrievable
- Two pipelines and seven stages were returned
- Every sampled deal probability matched its stage probability
- Deal records contain substantial commercial depth: forecast category, MEDDIC fields, competitors, AI scores, MRR/ARR, renewal, territory, history/version, and data-quality attributes

Blockers:

- Terminal-stage outcome is not synchronized with deal status
- Actual close dates are absent on terminal-stage deals
- The presence of advanced fields does not compensate for broken lifecycle invariants

## Finance, CPQ, and ledgers — score 4/5

Observed depth:

- 19 quotes: draft, sent, rejected, accepted, and converted states
- Four converted quotes linked to four confirmed orders
- Three orders linked to paid invoices
- One confirmed order legitimately had no invoice yet
- Quote/order/invoice source IDs and numbers were preserved
- All tested formulas reconciled:
  - discounted line totals
  - subtotal + tax − discount = document total
  - converted quote total = order total
  - invoiced order total = invoice total
  - paid invoice amount = invoice total
- Source quote version was carried to order custom fields

Evidence gap:

- No mutation was performed, so concurrent numbering, duplicate conversion, immutable revisions, tax rounding boundaries, partial payment, credit note, cancellation, refund, and replay/idempotency behavior remain unproven.

**Required next tests**

- Attempt duplicate quote conversion with the same idempotency key
- Concurrent numbering across multiple workers
- Decimal and currency rounding at line/document levels
- Partial/over-payment, refund, credit note, write-off
- Accepted/rejected/expired/void transition guards
- Invoice/order cancellation propagation
- Immutable ledger/event history and audit export

## Incentives and commissions — score 2/5

- Badge catalogue responds
- Contests are empty
- Commission statements are empty

Because won stages are not canonical won deals, commission generation cannot be considered functional. Validate exactly-once accrual, reversals, tier boundaries, split credit, currency conversion, approval/payment separation, and immutable statement history after repairing the deal event.

In sustained UI navigation, commissions and incentive endpoints later degraded to HTTP 500. A fresh session restored other finance endpoints, reinforcing the broader session/resource exhaustion concern.

## Workflow, approvals, and routing engines — score 1/5

The workflow builder exposes a broad node catalogue: conditions, waits, actions, email, webhook, field updates, activity/task creation, assignment, notification, approval, validation, SLA, fork, join, and end.

Depth inspection found many node types without meaningful configuration controls. There was no visible evidence of:

- versioning or immutable published definitions,
- typed field/event/variable selectors,
- credential/secret selection,
- retries, timeout, backoff, or idempotency,
- error branches, compensation, or dead-letter queues,
- schedules/time zones,
- execution replay and step-level audit.

Approval, workflow registry/execution, journey, cadence, and territory dependencies returned HTTP 500 during the focused sustained pass. The UI converted these failures into “No workflows,” “No approvals,” or zero-count states. An unavailable engine must never be represented as a valid empty registry.

Scores:

- Approvals: 1/5
- Workflows: 1/5
- Journeys: 1/5
- Cadences: 1/5
- Territories: 1/5
- Campaigns: 2/5

## Communications, support, and activity services — score 1/5

- Inbox exposes Gmail connection; Outlook remains “soon.” Sync, threading, outbox, retry, and error recovery were not testable.
- WhatsApp contact loading did not resolve; a related RSC navigation request returned 404.
- Under sustained navigation, Chatbot, Tickets, Knowledge, Portal, Activities, Tasks, Calendar, Notes, and Documents began returning top-level 502 responses.
- A fresh tab recovered, showing intermittent upstream/capacity behavior rather than a permanent route absence.

No external connections or messages were initiated.

## Identity, security, and platform governance — score 2/5

Positive:

- Primary authentication cookie is HttpOnly, Secure, and SameSite Strict.
- Strong baseline HSTS, framing, content-type, referrer, permissions, and cache headers.
- Audit internal-operations endpoint returned 200 and describes a durable internal stream.
- AI models, system settings, feature flags, and saved search returned 200 in the focused platform pass.

Blockers and depth gaps:

- Field permissions still returns HTTP 400 and cannot be administered.
- Roles remains “Loading roles…” without proven data.
- Users, tenants, company, SSO, health, privacy/GDPR, integrations, webhooks, mail, API keys, and migration often expose configuration shells without read-side inventory/status evidence.
- System Health made no observed readiness call and displayed only a shell.
- The secondary `nexus_session` cookie is JavaScript-readable and non-Secure.
- Login still routes the administrator to incomplete onboarding.
- New tabs intermittently displayed generic `User / Default Tenant / NX` while privileged builders remained accessible, instead of the authenticated Administrator tenant identity. This is a serious tenant-context, hydration, or audit-attribution concern.

System Map continues to claim “Needs Backend 0” while marking 29 of 65 modules Preview.

## Reliability regression

The representative three-round API probe was a major improvement in a fresh session:

- 60 calls across 20 endpoints
- Stable 200s for CRM, pipelines, finance, products, workflows, approvals, notifications, saved search, reports, funnel, Win/Loss, leaderboard, and incentives during the probe
- No 502 responses
- Global search consistently returned 404

However, two focused auditors independently reproduced broad degradation after only 9–13 sequential module visits. Business APIs began returning 500 and later top-level routes returned 502. Opening a fresh tab/session restored service. This strongly suggests resource exhaustion, session/tenant-context leakage, gateway affinity, connection-pool exhaustion, or unhealthy instance rotation.

The system therefore passes a short fresh-session probe but fails sustained ordinary navigation. It needs per-pod correlation and a soak test, not another isolated smoke test.

## Additional ledger and UX defect

The underlying quote/order totals reconcile, but line tables present post-discount unit/line values alongside a pre-discount subtotal and separate discount. For example, displayed line totals sum to $270,750 while subtotal is $285,000 and discount is $14,250. The final total is correct after tax, but the labels make the ledger appear contradictory.

Show list price, line discount, net unit price, net line total, subtotal definition, tax basis, and rounding explicitly.

## Production gates

## Consolidated service readiness

| Service area | Score | Assessment |
|---|---:|---|
| Authentication/session | 3/5 | Strong primary cookie and headers; onboarding and secondary session concerns |
| Users/RBAC/field security | 1/5 | Read-side lifecycle and field permissions not operational |
| CRM leads/deals/pipeline | 2/5 | Rich model; terminal outcome invariant broken |
| Forecast/planning | 2/5 | Forecast arithmetic has depth; planning effectively empty and read models disagree |
| Quotes/RFQs | 3.5/5 | Strong lifecycle/revisions; pricing presentation is ambiguous |
| Orders/invoices ledger | 4/5 | Arithmetic and lineage reconcile; advanced reversal/idempotency untested |
| Contracts | 1/5 | No representative lifecycle data |
| Commissions/incentives | 1/5 | Empty or failing; blocked by won-event inconsistency |
| Analytics/reporting | 1/5 | Transport improved; metrics contradict canonical records |
| Workflows/approvals | 1/5 | Broad builder shell; engine/configuration/observability insufficient |
| Journeys/cadences/territories | 1/5 | Registry/runtime dependencies fail or appear as false empty states |
| Communications/support | 1/5 | Limited depth and sustained-navigation 502 collapse |
| Audit/platform controls | 2.5/5 | Internal audit improved; health/readiness and governance incomplete |
| Reliability/capacity | 1/5 | Fresh-session smoke passes; ordinary sustained navigation degrades |

1. Repair and backfill deal terminal-state invariants.
2. Rebuild and reconcile analytics projections.
3. Generate commissions from corrected won events without duplication.
4. Make global search return correct results and authorization-filtered 200 responses.
5. Run event replay, duplicate, out-of-order, and poison-message tests.
6. Run ledger concurrency, rounding, reversal, and idempotency suites.
7. Validate RBAC, field security, tenant isolation, MFA, and audit immutability.
8. Complete an hour-long service matrix soak and a realistic 100-user workload.

## Verdict

The platform has moved from broad transport instability toward a functioning integration environment, and the finance ledger is a credible strength. It is still a production **NO-GO** because the central deal outcome invariant is broken and downstream engines disagree about the same records. Fix the canonical state/event model before tuning dashboards or adding more surface features.
