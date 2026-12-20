# Nexus CRM release checklist

20 December 2026 · Reconciled with `main` at `c13d38b1` · Branch `codex/production-readiness`

**Keep customer rollout on hold.** This candidate targets a one-team pilot for accounts, contacts, leads, deals, tasks and activities. The checklist records local evidence and the remaining environment and business checks. Assign an owner and record the deployed Git SHA for every staging result.

## Deploy with external delivery off

1. Back up every affected database, file store and existing key before migration. Preserve the integration encryption key. The preflight accepts existing 32-byte UTF-8, 64-character hex and base64-encoded 32-byte keys. Run `bash scripts/prod/test-integration-key.sh` before changing profiles. On a fresh installation the generator supplies a dedicated 32-byte UTF-8 value. Run `scripts/prod/preflight.sh` with the intended profile. Stop on an invalid key. Replacing an existing key can make encrypted data unreadable.
2. Keep `NEXUS_EXTERNAL_PROVIDERS_ENABLED=false` and `NEXUS_GOVERNANCE_FAIL_CLOSED=true` in the production overlay. Leave vendor credentials out of the pilot. Deny outbound provider traffic in the deployment network. Validate the rendered environment for every service. A network restriction remains important for custom workflows and connectors.
3. Apply the ordered Prisma migrations for CRM, Approval, Finance, Notification, Ticket and Portal. Apply the repository tenant policies and check them using the application role. Schema push alone omits SQL clocks, triggers, policies and reminder revisions. Verify the restricted relay role can read the outbox on each source, including Ticket.
4. Bring up Notification and the broker first, then the relay and writers. Deploy CRM before Reporting because the latter now requests complete stage aggregates. The reverse order can cause snapshot failures. Check startup, policy checks, the consumer groups and broker lag. A successful health request alone does not prove delivery.
5. Verify `GET /api/v1/integrations/availability` as a user with `integrations:read`. Expect `DISABLED`, no active delivery worker and a read-only Integration Hub. Check a restricted principal cannot read the endpoint. Test each disabled payment and send operation with synthetic data. No external action should execute or appear successful. The deployment switch does not verify credential validity or vendor connectivity.
6. For future activation, configure only the providers to be tested in a separate environment. Verify signatures on original request bodies, duplicate and out-of-order callbacks, revoked credentials, consent, failed payments, refunds, reconciliation and sandbox receipts. Review all consumers and workers before turning on the shared switch. A provider-specific release requires its own evidence.

## Forecast and commercial cutover

1. Migrate CRM and Incentive before starting the new writers. Install the tenant policies including CommissionOutcome. Let Analytics add the status and baseline columns before consuming deal snapshots. A stage probability change can update many deals and enqueue one event per active deal. Measure transaction time and broker lag on a representative stage before changing a large live pipeline.
2. In each approved tenant use a settings administrator to POST `/api/v1/analytics/admin/rebuild?dataset=deals`. This reads the current ledger, including tombstones, and appends versioned ClickHouse snapshots. It does not issue sales, payment or commission events. Require HTTP 200 with zero orphaned and mismatched deals. Run again with sales writes paused and require zero new rows. A 409 means newer or inconsistent data needs investigation. A 502 requires checking CRM access, pagination, FX and missing historical close dates. Preserve both histories. Never infer a missing close date from a draft or use a rebuild to issue historical payments.
3. Compare each owner, period, stage and currency against CRM. Only live OPEN deals in Pipeline, Best Case or Commit contribute. Won deals remain separate. Omitted, dormant and inconsistent open/closed records do not count. Unscheduled deals belong outside dated periods. Analytics also shows an all-period total, so compare its matching month for monthly reconciliation. Resolve outstanding FX conversions and historical open/closed conflicts before relying on totals.
4. Confirm two keys for one accepted quote create one order. Retry the winning key after interruption. Block any ambiguous legacy transition until its revision and existing order are reconciled. Require a newly accepted revision for a replacement after cancellation. Check completed payments against the order and review changed paid commissions in payroll before posting any adjustment. The outcome migration preserves known statement versions only. Investigate missing historical outcomes against CRM and the payout ledger before replay.
5. Run the following from an installed checkout against a **disposable**, provider-disabled stack with local password login, Chromium, and a configured USD base. The test creates two tenants, a pipeline and deals, then edits the larger deal using the web interface. The web service must route to the same Auth and CRM instances. Use the actual loopback ports.

```sh
NEXUS_AUTH_SMOKE_DISPOSABLE=1 \
NEXUS_AUTH_SMOKE_AUTH_URL=http://127.0.0.1:3000 \
NEXUS_AUTH_SMOKE_CRM_URL=http://127.0.0.1:3001 \
NEXUS_FORECAST_SMOKE_WEB_URL=http://127.0.0.1:8080 \
node scripts/ci/auth-tenant-smoke.mjs
```

6. Once all images for the release commit exist, run the cold-start workflow on a ref pointing at that exact commit. Select `certify_release`, set `image_tag` to the full commit SHA and keep both smoke options and policies enabled. Retain all five sequential attempts. A default single start is insufficient for certification. Confirm staged image IDs with `scripts/prod/verify-release-images.sh`, restore both backup types with `scripts/prod/backup-verify.sh` and check the rollback target with `scripts/prod/rollback-drill.sh`. Measure an actual rollback on an isolated staging copy. Production approval remains separate.

## Existing records and reminders

New writes produce schedules and cancellations through transactional outboxes. Existing records are not bulk-notified on deployment. Review tenant policies first. To initialize an approved workspace, run the following against the **owning database** using a protected connection profile. The default preview rolls back all rows. PostgreSQL sequence values can advance during preview.

```sh
psql -X -v tenant_id="$TENANT_ID" -v source=Activity -f scripts/db/seed-reminder-schedules.sql
psql -X -v tenant_id="$TENANT_ID" -v source=Activity -v apply=true -f scripts/db/seed-reminder-schedules.sql
```

Process up to 500 records at a time. Pass the last returned ID as `-v after_id=...` for the next page. Check the queue after each page. Keep tenant and source unchanged while paging. Repeat for the selected sources.

| Owning database | Source names |
| --- | --- |
| CRM | Activity, Deal, Lead |
| Finance | Quote, Invoice, Contract |
| Ticket | Ticket |
| Approval | ApprovalRequest |

Automatic delivery is in-app. Each reminder policy accepts a time zone such as `Africa/Cairo` for quiet hours. Existing policies retain UTC. Quiet hours suppress external alerts while leaving the in-app inbox available. The scanner handles up to 200 due schedules per workspace per minute. Deal stagnation follows the CRM stage threshold. Invoice recipient selection requires a linked order owner. Renewal reminders use active contracts. Check quiet hours, assignees, cancellations, changes of owner, missed-event repair and queue capacity for each pilot tenant. Reconcile outbox and consumer failures before replaying events.

## Local verification and release gates

- Run `node scripts/check-tenant-binding.mjs --check`, `node scripts/check-event-contracts.mjs --check`, `node scripts/check-internal-calls.mjs --check` and `node scripts/ci/check-tenant-suite-coverage.mjs`. Review the pre-existing exceptions separately. Four special services remain on the tenant-binding register. Coverage of the matrix is a configuration check.
- With the pinned local ClickHouse image available, run `node --import tsx scripts/ci/check-starter-queries.mts` from the checkout root. It loads the analytics DDL in a disposable network-disabled process, replays duplicate records alongside a different tenant and executes six reports plus six drill-downs. The money fixtures distinguish source from base amounts. Reconcile live projections with the actual source ledgers separately.
- Run all tenant suites and root CI on the exact candidate. Keep the QA databases disposable. The settings concurrency test retains its synthetic audit evidence in the isolated database to respect append-only history.
- Require five clean full-stack starts on the same image set, matching deployed SHA, authenticated staging login and two-tenant positive and negative user journeys. Include lead import, duplicate prevention, conversion, reassignment, task completion, deal stage changes, exports, audited customization and access removal. Verify English and Arabic, keyboard controls, expired sessions and mobile layouts.
- Restore a fresh backup into isolation. Compare database totals, relationships, files, audit history, role permissions and decryption. Rehearse rollback and measure recovery time. A local CRM restore only covers a subset of that evidence.
- Pause on tenant exposure, unauthorized changes, financial variance, lost records, duplicate effects or unrecoverable queue failures. Stop writers and dispatch, preserve evidence and reconcile later writes before any rollback. Protect the outbox and schedule revisions from partial restores. Obtain Platform, Security, QA, Sales Operations and Support sign-off before the pilot. Require Finance approval for commercial workflows.

## Verification after reconciliation

Use [PR #409](https://github.com/Ashour158/Nexus/pull/409) for the checks on each commit. Record the selected head and the runtime image manifest together. Branch checks alone cannot establish a deployment. The staging job now requires SSH deployment and health verification, checks the tag and local image ID of each application instance, and rejects restarts. Automatic cold starts request policy enforcement, login and the broker-backed timeline walk.

- The local ClickHouse replay starts with USD 5,000 in January and USD 2,000 weighted. After editing, only March remains, with USD 9,000 and zero weighted. Archive removes the deal. Reopening also reverses prior wins. Before switching management reports, compare previously projected deals to the CRM source, reconcile missing events by tenant and version, then compare amounts, counts and month buckets again. A new consumer cannot reconstruct unrecorded history.
- Two quote conversions with distinct idempotency keys against an approved revision produced one order in PostgreSQL. A replay returned the stored order. A paid commission with a changed currency, plan or split requires payroll review on re-win.
- Isolated PostgreSQL restore preserved CRM task and outbox data and tenant separation. Two competing relays with local Kafka produced a single reminder, processed cancellation and delivered a ticket warning and a note mention.
- A transaction-scoped volume check as the restricted database role inserted 50,000 leads and 15,000 open deals across 100 synthetic owners. All owners had 500 leads and 150 deals. Totals were USD 1,500,000 open and USD 600,000 weighted. Switching tenant returned zero records. The transaction was rolled back.
- Compare application-level results across 100 signed-in identities, 50,000 leads and 15,000 deals before enterprise rollout. Record role, concurrency, response times, failures and reconciled totals. Database-only timing does not establish application capacity.

## Earlier evidence before reconciliation at de5ae282

These checks used local synthetic data. Test counts overlap across runs and should not be added together.

- The focused run passed 127 tests across 28 files with zero skips. It covered settings concurrency, mapped CRM imports and rejected-row retry, lead conversion, bulk permission checks, finance lifecycle events and provider controls. A later targeted run passed 31 analytics tests after the live ClickHouse check exposed missing conversion fields.
- The pinned ClickHouse image executed the six Report Studio starters plus their drill-downs using the repository DDL. Each query ignored a second tenant and duplicate events. Monetary results used the converted value 75 instead of the source value 150. This exercised a local ClickHouse process, without live ingestion or the browser.
- With two relay instances, an actual Kafka broker and separate PostgreSQL databases, a new CRM task produced a single persisted reminder across two concurrent scans. A cancellation stopped future checks. A ticket produced an SLA warning and two mentions of the same user on a CRM note produced one inbox notification. The harness started the consumer and invoked the scanner directly. The timed production process and browser push remain separate checks.
- A local PostgreSQL dump and restore preserved the sample CRM task and its complete outbox event. Cancelling on the restored copy produced a new event without changing the original. A different tenant could not read the restored task. Attachment stores and encrypted customer records were outside this exercise.
- The 2,001-deal snapshot fixture verified that deleted and closed deals did not inflate the total. Reporting's replacement test checked empty, malformed and mixed-currency results. The UTC snapshot boundary remains separate from tenant-local reminder settings.
- The Windows Next.js production build passed. A local server running the built app returned 200 for login, redirected anonymous visitors from Deals, Integration Hub, notification settings and Report Studio to login, and returned 401 for anonymous admin settings, team forecast and activity requests. This does not validate a signed-in browser session or the Linux deployment image.
- Web lint, targeted TypeScript checks, the Compose configuration check with dummy values, seven OpenAPI comparisons, event contracts, tenant binding and the tenant coverage guard passed. The tenant binding register still lists Analytics, Realtime, Audit Consumer and Outbox Relay as special cases. The internal-calls checker still has three existing exceptions.
- The machine ran out of available memory during concurrent tests and Docker later stopped. The affected suites were restarted on fresh test databases. No staging or production services were used.

### Tenant matrix results

All 29 configured suites passed using the local tenant-suite runner and skip checker, with 1,978 tests passed, no failures and no skips across the final successful runs. The runs used fresh PostgreSQL schemas and synthetic credentials. These are per-service test totals, including service unit tests. The matrix was executed in batches as changes landed. It still needs a clean CI run on the release commit.

| Service | Passed |
| --- | ---: |
| notification-service | 28 |
| data-service | 50 |
| ticket-service | 36 |
| integration-service | 138 |
| audit-consumer | 12 |
| blueprint-service | 15 |
| campaign-service | 4 |
| notes-service | 10 |
| search-service | 15 |
| storage-service | 15 |
| approval-service | 33 |
| document-service | 16 |
| email-sync-service | 51 |
| activities-service | 16 |
| reporting-service | 115 |
| portal-service | 33 |
| chatbot-service | 38 |
| incentive-service | 17 |
| knowledge-service | 25 |
| billing-service | 13 |
| cadence-service | 29 |
| comm-service | 68 |
| territory-service | 31 |
| metadata-service | 57 |
| planning-service | 21 |
| finance-service | 424 |
| workflow-service | 175 |
| auth-service | 148 |
| crm-service | 345 |
| **Total** | **1,978** |

## Scope limits

- See the [data exchange matrix](data-exchange-matrix.md) for six guided import targets, projected exports and supported batch operations. The workbook parser limits files to 5 MB and 16 MB expanded with one visible sheet. Validate per-module fields, access, row counts, duplicates and rollback before promising exchange for additional entities.
- CRM bulk changes enforce separate permissions for leads, contacts, accounts and deals. Do not present mass mutation as universal. Immutable audit history and issued financial records require their own controlled workflows.
- Commercial issuance is restricted to USD, EUR, GBP, EGP, AED, SAR and QAR. Three-decimal currencies still require storage, arithmetic and reconciliation work. Pipeline snapshots reject mixed currencies to prevent misleading totals.
- Keep non-quote commercial portal flows, autonomous AI execution, external delivery, country-specific clearance and payment processing outside the pilot. Broader indexing, scheduled export, rollup repair and independent disaster-recovery exercises require further validation.
