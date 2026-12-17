# Nexus CRM release review
17 December 2026 · Release candidate on `codex/crm-phases-10-15`

**Decision — keep production rollout on hold.** All 38 recommendations from the review of `266ed13f` have implementation work in this candidate. The grouping below is for tracking. A commit identifies the implementation and does not imply customer or provider sign-off.

[Review tracker with all 38 findings](Nexus-Phases-10-15.csv) · [Dependency triage with scanner references](security/Nexus-Dependency-Triage.csv)

## What the local checks establish

- The PostgreSQL lead-to-payment test creates the lead and deal, obtains approval through the approval service, renders and sends the quote, verifies the CRM projection, converts it to an order, issues an invoice and records payment. Its companion checks a rejected proposal. Both passed with an in-process event broker. Pending and rejected proposals retain their proposed amount. Direct approval, send, acceptance and order conversion are blocked.
- The Next.js production build completed with 278 static pages. All five Chromium journeys passed against the build with simulated API responses. They cover operator recovery, departing-owner transfer and export, import correction, expired WhatsApp sessions and preservation of settlement proof on failure. Run `node e2e/release-journeys.mjs` from `apps/web` after building. The build skips lint by configuration. Sentry and Vitest reported deprecation warnings.
- The combined Vitest run passed 138 tests in 29 files on the refreshed dependency tree. A follow-up run passed 21 tests across seven files including signup provisioning, administrative jobs, quote package access, campaign consent, WhatsApp and route guards. These runs overlap.
- All 33 ticket tests passed, including concurrent queue selection, SLA ownership permissions, isolation and the overdue sweep. Separate database runs passed 13 portal, 10 communications, five integration, nine knowledge, one workflow rollback and one ownership replay test. The mocked mail transport recorded one accepted message across duplicate intents and none for a contact that opted out.
- The event checker reported 309 publishers, 795 handlers, 50 started units, zero exceptions and zero unresolved findings. The tenant checker found zero violations and retained its existing four service exceptions. The internal-token check found no new direct reads and reported 37 existing files pending migration. All 48 webhook names passed the registry routing check. The five OpenAPI comparisons and merged Compose role check passed.
- The seven new migrations ran on disposable PostgreSQL databases for auth, chatbot, incentives, integrations, knowledge, ticketing and workflows. The shared isolation scripts forced policies on 63 tenant tables across workflow, knowledge, campaigns, incentives, chatbot, portal and tickets. A custom-format backup of the ticket database restored into a fresh database. A saved calendar survived, all 11 ticket tables retained forced policies and the application role without a tenant could not see the control row.
- The team passed 43 mobile tests and generated Android and iOS bundles with a placeholder gateway. No signed-device or live-provider acceptance is implied.

## Release gates

1. **Release engineering** should run the branch as a single remote CI candidate, including container scans and the full database posture scripts. The local checks do not cover every CI job. Some service suites skipped tests that require live services or additional isolation fixtures. The full Bash mutation suite was not run. Preserve a verified pre-upgrade backup and the previous image IDs. Rehearse a full stack restore and app rollback in staging before approving production.
2. **Security and service owners** should triage remaining findings by runtime exposure. Trivy 0.70.0 used the cached database against the two lockfiles. With development dependencies included, the root scan reported 0 critical, 77 high, 103 medium and 18 low. The separate native lockfile had no findings. The root scan excluding development dependencies reported 0 critical and 71 high. Rebuild and rescan images with a refreshed database before sign-off.
3. **Operations** should apply service migrations followed by shared tenant functions, isolation policies and app/relay grants. Run the metering preflight against the populated inventory. Configure `NEXUS_SIGNUP_PLAN_JSON` from a billing-approved plan or provision each tenant via the usage API. The template requires a plan name, enabled flag and limit plus hard or soft mode for custom modules, sandboxes, workflow runs, WhatsApp conversations, e-invoices and AI runs. Do not infer commercial limits from example data.
4. **CRM and sales managers** should validate stored role arrays and refresh sessions. Sales reps who run mandatory blueprints need `blueprints:read` and `blueprints:transition`. Existing explicit grants remain untouched. Confirm independent approvers and entity assignments. The [reconciliation runbook](runbooks/CRM_RECONCILIATION.md) covers transfer, export, forecast and payroll boundaries.
5. **Integration owners** should verify the deployed gateway with a real OAuth client, sandbox clearance, ERP callbacks and broker recovery. Compare accepted and suppressed messages against provider receipts. Check the calendar and WhatsApp flows using approved test accounts. Review evidence on Android and iOS devices. Keep AI execution disabled.

## How to reproduce the critical checks

Use separate, disposable databases. The [core test setup](../tests/e2e/README.md) lists the three service URLs for `pnpm test:core-loop`. For the ticket and portal tests, apply the shared PostgreSQL tenant functions and isolation scripts after the service migrations. Use a non-owner application role with no RLS bypass for the isolation client. The service-specific database suites reset their own fixture tables.

For campaign verification, provide `NEXUS_TEST_CAMPAIGN_DATABASE_URL` and `NEXUS_TEST_COMM_DATABASE_URL` to the respective delivery and consumer database tests. The tests simulate a rejecting producer and an unavailable consent lookup. They verify durable intent, duplicate replay, suppressed delivery and reconciliation. A live broker and a sandbox mailbox are still required to prove recovery across processes.

## Critical dependency triage

| Owner | Scope | Resolved lockfile versions |
| --- | --- | --- |
| Web engineering | Next.js monitoring and build integrations | @sentry/nextjs 10.78.2 |
| Platform engineering | Process invocation, token parsing and forwarded addresses | cross-spawn 7.1.2, fast-jwt 6.3.8, proxy-addr 2.0.8 |
| Developer tooling | Test runner, worker pool and bundler | vitest 3.2.7, tinypool 2.2.0, vite 6.4.6 |

Next.js remains pinned by the lockfile to 15.5.31. The candidate contains no recorded waiver for a critical dependency.

## Phase 10 · Sales and customer handoffs

| Review | Implemented behavior | Evidence commit | Remaining acceptance or limitation |
| --- | --- | --- | --- |
| S1 · Lead conversion | Conversion honors pipeline and optional deal creation. | `50d8d1de` | Check production default stages and duplicate matching. |
| S2 · Buyer and currency on quote emails | Quote mail checks the selected buyer and rendered version, includes the quoted currency and records delivery failures. | `acd329e1` | Verify a real buyer inbox, link expiry and delivery retry in staging. |
| S3 · Actions that reflect quote state | The handoff screen exposes quote actions using the current lifecycle and buyer state. | `acd329e1` | Exercise signature and document providers. |
| S5 · Reply drafts by conversation | Conversation-specific drafts survive a send failure while the inbox stays mounted. | `50d8d1de` | A browser reload discards these drafts. |
| S6 · RFQ reviewer handoff | Reviewers can return RFQs with reasons and move a revision toward conversion. | `acd329e1` | Walk the live reviewer permission matrix. |
| S7 · Meeting time and customer invitation | Events use provider appointment times and keep CRM references out of invitation text. | `50d8d1de` | Resync existing events and inspect provider reminders. |
| C7 · Customer self-service onboarding | Customers activate with an expiring invitation and set their own credentials. | `3ce8351b` | Share invitations securely. Automated distribution is outside this flow. |

## Phase 11 · Commercial controls

| Review | Implemented behavior | Evidence commit | Remaining acceptance or limitation |
| --- | --- | --- | --- |
| F1 · Credit after the first ERP import | Credit checks combine imported outstanding amounts with the CRM fallback limit. | `fcc2881e` | Reconcile one full ERP aging cycle. |
| F2 · Credit on milestone issuance | Milestones preserve the remaining committed order exposure. | `fcc2881e` | Check representative withholding and installment contracts. |
| F3 · Discount and entity margin decisions | Pricing derives the discount from line values and evaluates entity review floors. | `31c10759` | Review policy data for each legal entity. |
| F4 · Independent approval tiers | Workflow tiers require separate approvers and bind the decision to the quote revision. | `4955d564` | Validate the named approvers for each policy before rollout. |
| F5 · Tax after a revised discount | Repricing recalculates post-discount tax and revised totals. | `31c10759` | Confirm rounding on a sample of real contracts. |
| F6 · Commission accuracy and earned cash | Margin payments require evidence. Cash eligibility uses fully paid linked invoices and rechecks reversals. | `7f7ac325` | Payroll must reconcile adjustments to money already paid. |
| F7 · Recurring add-ons and renewal approval | Add-ons use covered periods and renewal drafts enforce final approval. | `fcc2881e` | Choose the renewal buyer before sending. |

## Phase 12 · Business operations and reporting

| Review | Implemented behavior | Evidence commit | Remaining acceptance or limitation |
| --- | --- | --- | --- |
| B1 · Campaign launch versus delivery | Concurrent sends deduplicate, consent is checked before dispatch and held messages can be retried. | `72b32b62` | Test broker recovery and SMTP receipts. Provider acceptance alone does not prove delivery. |
| B2 · Mixed-currency dashboards | Reports exclude missing rates and expose the currency and excluded amounts. | `7f7ac325` | Compare a live ClickHouse report with its source records and export. |
| B3 · Quarter close and forecast ownership | Forecasts persist owner submissions and manager overrides by UTC period. | `7f7ac325` | Verify period close and team assignments against the operating calendar. |
| B4 · Marketing attribution | The last eligible click gets the win. Earlier campaigns receive influence only. Revenue remains separated by currency. | `72b32b62` | Replay late events against the chosen attribution model. |
| B5 · Support capacity, calendars and SLA ownership | Queue capacity is serialized. SLA owners configure workdays, time zone and holidays. | `3ea89468` | Assign managers and verify regional calendars. |
| B6 · Activation for each invited user | Invitees complete a personal follow-up independent of tenant setup. Monthly role cohorts appear in Operations. | `580ce984` | Provide persistent web data storage and check shared storage before scaling replicas. |

## Phase 13 · CRM administration

| Review | Implemented behavior | Evidence commit | Remaining acceptance or limitation |
| --- | --- | --- | --- |
| C1 · Ownership transfer and privacy exports | A durable admin job reconciles ownership and provides encrypted CRM profile exports. | `91379c4c` | A full privacy request also needs review of other systems and communications. |
| C2 · Workflow preview can imply false success | Workflow previews evaluate branches without writing and indicate actions requiring execution. | `0cb9d39d` | Test provider effects in a separate sandbox. |
| C3 · Mandatory blueprint rules | Transitions check saved records and distinguish execution permission from design rights. | `5f18d69d` | Review stored role grants and refresh signed-in sessions. |
| C4 · Reversible workflow publishing | Complete versions restore triggers and workflow definitions atomically. | `0cb9d39d` | Older versions lacking trigger snapshots cannot be restored. |
| C5 · Contact CSV consistency | Contacts and the wizard use the same preview and durable import jobs. | `b7c32769` | Resolve invalid rows before reimport. |
| C6 · Knowledge publication and attachments | Drafts are editor-only across read paths and bounded attachments persist. | `36a2a9d4` | Up to four attachments and 384 KB in total. |
| C8 · A single recovery view for operator work | Operations lists recent imports, ERP postings, campaign deliveries and admin jobs with claims and retry requests. | `580ce984` | Only confirmed retryable states allow retry. Reconcile interrupted imports before uploading corrected rows. |

## Phase 14 · Platform and mobile reliability

| Review | Implemented behavior | Evidence commit | Remaining acceptance or limitation |
| --- | --- | --- | --- |
| S4 · Offline prospect capture | The offline queue retains provisional prospects and requests review of possible matches. | `7f80633a` | Verify on signed devices and the real mobile gateway. |
| T1 · Standard clearance and ERP delivery | Clearance uses an active entity and reserves usage before sequence allocation. | `49f0b6f7` | Run concurrent clearance with a sandbox provider and inspect ERP postings. |
| T2 · External API through the supplied gateway | Gateway rules expose public OAuth and versioned API routes. | `49f0b6f7` | Check the deployed HTTPS origin and OAuth redirect chain. |
| T3 · Plan provisioning on upgrade | A deployment preflight reconciles inventory. Signup can install a validated six-meter template. | `f593edbc` | Configure the signup template or provision through billing. Missing plans block metered writes. |
| T4 · ERP recovery and credit notes | ERP subscriptions reconnect, credit notes carry a legal entity and failures have a retry path. | `49f0b6f7` | Reconcile data predating broker retention separately. |
| T5 · WhatsApp code delivery and retry | WhatsApp challenges persist delivery state and constrain replacement codes. | `49f0b6f7` | Verify resend, expiry and provider callbacks in a test account. |
| T6 · AI action receipts and undo | AI reviews record decisions. Domain execution and undo remain disabled. | `96f0574f` | Require target-service receipts and version checks before enabling writes. |
| T7 · Explicit limits on agent decisions | Bounded reviews require explicit actions, currency, ceiling and independent reviewer. | `96f0574f` | Assign active reviewers with the required permissions. |
| T8 · Integration choices that can finish | Sync choices reflect supported provider combinations. | `49f0b6f7` | Exercise provider-specific synchronization with approved test accounts. |
| T9 · Offline retries and retained notes | Offline intervals preserve retries and completed receipts minimize local payloads. | `7f80633a` | Run device restart, reconnect and discard checks on both platforms. |

## Phase 15 · Release testing and recovery

| Review | Implemented behavior | Evidence commit | Remaining acceptance or limitation |
| --- | --- | --- | --- |
| T10 · Release candidate and operating evidence | Combined candidate includes the dependency refresh. Local restore, RLS and scan evidence are recorded below. | `5642047a` | Release remains blocked by combined remote CI, high-severity triage and staging acceptance. |
