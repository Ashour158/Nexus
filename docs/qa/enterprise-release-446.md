# Enterprise release acceptance

Baseline 06e68447. Six technical phases and the final release decision remain open. A row describes a release condition, not a claim of delivery. The technical lead owns integration and acceptance and a reviewer independent of the implementer must reproduce the result.

## Rules for every feature

1. Identify the role, business outcome, allowed fields and receiving role. Trace the actual page, BFF, API, database, job or event, downstream effect and audit history. Record the release SHA and migration state.
2. Show a permitted user completing the journey, reloading in a new session and observing the persisted result in the destination. Test a denied role and a second tenant. Check field masking, changed permissions and direct API behavior as well as navigation.
3. Exercise invalid input, cancellation, timeout after write, replay and simultaneous edits. Require actionable errors and one durable effect. No false success, silent truncation, stale protected data or fabricated history.
4. Attach named tests, browser evidence, relevant service logs without sensitive data and reconciliation figures. Record skips explicitly. Mocks and unit tests cannot replace database, event or browser evidence. Include keyboard, Arabic, narrow screen and desktop checks for changed interfaces.
5. Require independent review, clean type checks, migrations on populated and clean databases, passing CI and a verified rollback path. Recheck affected paths on the deployed SHA. Reopen dependent checks after changes.
6. A phase passes only when every item below has linked evidence, all critical and high findings are resolved and the receiving business role accepts the result. Missing evidence keeps the item open. No automatic provider sends.

## 1 — Sales productivity · Sales engineering

- Run a day across leads, calls, meetings, messages, cadence steps, approvals and deals. Verify unified priority, next item, snooze, reassignment and rescheduling. Measure steps and elapsed time against the same dataset on baseline.
- Complete tasks through Tasks and My Day. Confirm outcomes on the customer timeline and exactly one dated follow-up after a lost response. Deny completion without the correct permissions. Confirm reminders and disposition-driven routing.
- Exercise buying committees, qualification requirements, customer hierarchy, joint action plans, customer financial and support context, competition and close-date explanations. Verify customer-facing and internal access separately.
- Verify role favorites, search, full-page editing and consistent lists. Measure response time, follow-up completion and coaching outcomes.

## 2 — Governance · Metadata engineering

- Use a 40-field custom module. Reorder, hide and restore columns. Change user, tenant, permissions and schema. Confirm personal and shared views across devices and fresh sessions.
- Verify role layouts, conditional fields, formulas, rollups, related records, search, analytics, bulk operations, workflow and approval parity. Block unsafe dependency removal.
- Enforce mandatory fields, documents, checklists, exception reasons, delegation, SLA escalation and audit history through forms, imports, API, bulk and automation. Simulate, approve, version, publish and revert a sandbox change.

## 3 — Analytics · Platform engineering

- Reconcile every opening-to-closing movement in original currency against identifiable records. Distinguish creation, reactivation, amount changes, slippage, losses, wins, transfers and access changes. Unknown history must remain unknown. Verify role changes and revocation.
- Verify forecast scenarios and historical accuracy by seller, team and manager. Separate bookings, billed amounts, collections and recognized revenue. Test fiscal boundaries and FX provenance.
- Build, resize, save, share, restore, drill through, export and schedule a filtered multi-source dashboard. Verify calculated metrics, comparisons, targets, alerts and departmental reports against source data.

## 4 — Intelligence · Platform engineering

- Check risk signals against exact sources, dates and permitted fields. Distinguish rules from trained output. Verify low-data behavior, feedback, evaluation, drift and rollback for each prediction.
- Validate account briefs, approval guidance, lead prioritization, forecast anomalies, churn, expansion, summaries, coaching and reporting with held-out tenant examples. Reject unsupported claims. Confirm review, authorization and reversal of consequential actions.
- Compare action adoption and outcomes against the pilot baseline. Do not claim uplift without a measured cohort.

## 5 — Commercial lifecycle · Commercial engineering

- Reconcile verified wins across first, last and linear attribution by currency, including missing historical evidence and repeat touches. Tie campaign expenses to ROI. Validate consent, suppression, frequency, lead handoff and recycling, experiments, forms and journey performance.
- Verify catalog dependencies, costs, customer prices, quote revisions, approvals, terms, fulfilment, instalments, collections, disputes, exposure, margin, contracts and renewals through downstream records.
- Confirm portal access, installed base, warranty, entitlement, business-hours SLA, reopen, escalation, satisfaction and service profitability. Ensure unresolved service risks reach sellers.

## 6 — Certification · Technical lead and operations

The Chromium job runs `pnpm exec tsx scripts/qa/enterprise-roles.mjs` on the production Next build using the role manifest and controlled API responses. It checks forecast access, replay after an uncertain task write, the mobile rep's task link and rescheduling, expense reversal and shared column selection. It isolates UI behavior. Authentication, service authorization, persistence and performance require separate evidence.

- Repeat the 8-role matrix, negative authorization tests and lead-to-collection journey. Verify migrations, tenant isolation and financial reconciliation on the exact candidate.
- On isolated infrastructure exercise 500 authenticated sessions, 100,000 accounts and one million activities. Record load mix, warmup and sustained duration. Require read p95 below 500 ms, write p95 below 1 second, common dashboards below 3 seconds, errors below 0.1%, zero lost writes and zero tenant leaks.
- Restore independently encrypted backups with separate key recovery, verify all stores, jobs, event lag and application reads. Exercise failover and backlog recovery within agreed recovery targets.
- Obtain accessibility, mobile, Arabic and English, independent security and customer approvals. Track disabled vendor integrations separately until sandbox certification is authorized. Require evidence before enabling each integration.


## 7 — Release decision · CTO and receiving teams

Use the first six sections as gates. Link each check to the candidate, environment, role, test artifact and independent reviewer. Record an unmet gate even when earlier releases passed it. Release only after all seven decision checks below are satisfied.

- [ ] Match the exact release commit with the migrated databases, running images and deployment checkout. Rehearse rollback with a populated store. On upgrade, review the locks for both CRM dispatch indexes. Drain old publishers before switching to split dispatch. Pending edits without a base revision must be rejected and resubmitted.
- [ ] Attach CI, tenant coverage including every root skip, service startup and the eight-role deployment rehearsal. Verify both English desktop and narrow Arabic interaction. Track independent accessibility review separately.
- [ ] Reconcile a lost save response using the saved revision, manual review where needed and one durable effect. Require an independent check of stale decisions, field masking, cross-tenant isolation and competing edits.
- [ ] Load the two-tenant test fixture with 500 signed-in sellers, 100,000 accounts, a million activities and 25,000 opportunities. Each seller owns 50 opportunities. Reconcile EGP 25,001 and KWD 864.375 on every snapshot. Run the existing latency and isolation gates while the backlog is pending. Reject a small pilot CPU profile as capacity evidence.
- [ ] For each tenant record the first live account event while earlier reminders remain pending, maximum dispatch delay, terminal errors and consumer lag. Reconcile the ordered tuples of tenant, activity, assignee and revision with the receiving schedules. Require every delivery and zero unexplained duplicate effects.
- [ ] Rehearse recovery of all four stores, application reads, jobs, separate key retrieval and failover on the candidate. The [CTO blueprint](../CTO_BLUEPRINT_EXECUTION_PLAN.md) sets a recovery point under one hour and service recovery under four hours. Record both intervals for the full exercise. A database-only stopwatch cannot establish service recovery.
- [ ] Collect independent security, accessibility, customer and receiving-role decisions, plus comparable seller baseline and measured outcome samples. Record any deferred providers and keep them disabled. Attach the evidence to the release PR before approval. Recheck the deployed commit after the merge.

The [disaster recovery runbook](../runbooks/DISASTER_RECOVERY.md) contains historical results. The [pilot acceptance guide](../runbooks/pilot-sales-acceptance.md) and [intelligence verification guide](sales-intelligence-449.md) define exercises. They do not give approval for a later release.

### Repeating the seller workload

Use [enterprise-capacity.cjs](../../scripts/qa/enterprise-capacity.cjs) in a disposable driver on an internal Docker network with its own web, service, broker and database containers. Never mount production data. This test edits and restores the description of each synthetic account. It requires a private, transient `/tmp/sessions.json` array containing each login's `i` (1 to 500), `tenantId`, `userId`, `accountId`, `activityId`, `accessToken` and `exp` (epoch seconds). Only use synthetic sellers with the fixture IDs checked in the script. Keep the session file out of artifacts. Destroy the driver after the run.

Run `node enterprise-capacity.cjs` after confirming that the BFF resolves `crm-service:3001` to the chosen topology. Verify actual traffic on every worker. The test ramps for 30 seconds, warms up for 30 and measures five minutes with deterministic 8–12 second pauses between actions. Record the JSON summary, CPU limits, release, active backlog and paired database checks. A timed-out edit may have committed. Reconcile outstanding markers by revision before another run. A passing result covers account and activity reads, guarded account changes, snapshot totals and cross-tenant denials only. Verify the event destination and other release gates independently.

### Reconcile the disposable capacity run

For a fresh two-tenant exercise with exactly 500 synthetic sellers, 100,000 accounts with initially null descriptions, one million activities and 25,000 opportunities with one scheduled reminder each, retain the source and destination databases until the relay and consumers drain. Use the same fixture IDs as the driver. Keep external delivery disabled. Run these two checks using the authorized read-only verification profiles for the isolated databases.

```sh
PGSERVICE=capacity_crm psql -X -f scripts/qa/enterprise-reconcile-crm.sql
PGSERVICE=capacity_notifications psql -X -f scripts/qa/enterprise-reconcile-notifications.sql
```

The first check requires one edit and one restoration in the published outbox per seller and confirms the restored descriptions. The second joins each expected deal to its recipient and tenant. Both return nonzero for incomplete results, including when the verifying role cannot see both synthetic tenants. Store the aggregate output with the browser and driver results. When an early check fails, investigate the queue and rerun only the read-only checks. Replaying the writes against the same fixture invalidates the exact event counts.
