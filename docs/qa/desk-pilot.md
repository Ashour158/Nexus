# CRM and Desk pilot

**Release on hold.** Each product owns its database, session, permissions and events. Deploy each service's migrations before its code. Keep both bridge variables absent for standalone operation. No existing ticket is transferred.

## Expanded pilot

The CRM ticket connector supports summary, create, receipt, conversation, reply and attachment. Reverse operations include account, referral and referrals. Keep all grants off until independently approved. The signed Desk asset service has its own key and origin. Revoke it separately.

- To read public conversations, add conversation with summary. Add reply for public messages and attachment for approved files. Replies require tickets:update. Downloads are limited to 2 MiB per file, PDF, JPEG or PNG, with authorization repeated for each request. Files are downloaded as binary. Internal comments and unscanned files are excluded. Peer responses are bounded.
- For referral review status add referrals alongside account, summary and referral. The sending Desk actor can look up their own outcomes. A referral does not create a deal.
- On an uncertain case submission, retry identical details or use Check existing case on the account. The latter resolves the original intent without creating a second case. A missing confirmation needs investigation. Do not refile automatically.
- Under Connection settings, a mapped integrations manager can disable one account's CRM case and referral link immediately for the current epoch. This writes a tenant-scoped revocation receipt. Re-enabling requires a new grant epoch. Close open sessions and reconcile in-flight actions. This control does not disable the equipment channel.
- To approve equipment separately, include units, the explicit Desk customerId and a dedicated HTTPS assetOrigin on the inventory entry (customerId belongs on each link). The CLI writes finance.json for finance-service NEXUS_DESK_ASSETS and assets.json for Desk asset NEXUS_CRM_ASSETS. The two files share a distinct key. Neither ticket connector receives it. Deploy all migrations for Finance, asset, warranty and PPM before enabling. After disconnect remove both asset variables and restart workers. Verify pending handoffs first.
- The asset worker delivers ACCEPTED, SWAPPED and RETURNED via /api/v1/assets/crm/units. Compare the shared fixtures in contracts/desk/assets.v1.json. Reconcile the unit and service terms on both sides before enabling live vendor actions. Returning a unit does not authorize credit or initiate a refund.

## Pairing

1. Record release SHAs, tested backups, queue lag, open counts, clocks and approvers on both systems. Start with one test tenant pair and one unambiguous requester. Confirm that the requester history and CRM display name can be shared with the named actors. Exclude shared mailboxes, multiple contacts, restricted accounts and consent exclusions. Never include private notes in referrals.
2. Use the input in [the pairing test](../../scripts/qa/desk-pair.test.mjs), wrapped in an array. Obtain distinct approval references and current plan attestations from both owners. Give each grant a canonical ISO UTC expiry within 30 days. Run `node scripts/qa/desk-pair.mjs inventory.json` for offline validation. Validation alone creates no files. To issue deployable grants, follow the [independent approval and rotation procedure](desk-authority.md). The issuer requires two signatures, current identity and seat records and an unused epoch. Keep grants short-lived. An offline issuance cannot detect plan or roster changes after deployment.
3. Through independent secret stores, inject crm.json into CRM service as NEXUS_DESK_BRIDGE and desk.json into Desk ticket-engine as NEXUS_CRM_BRIDGE. Use fixed HTTPS peer origins without trailing slashes or paths. Restrict network access to these peers. Start with summary and account scopes. Enable create and referral only after the corresponding gates pass. Restart all replicas. Never send the secret to a browser.
4. On suspension or unlink remove both grants, restart every replica, end sessions, invalidate caches, reconcile pending receipts and retire secrets. Requests in flight can still commit. Keep Desk cases there. Increase epoch and rotate both secrets for re-pairing after reconciliation.

## Ownership

Peer JSON POST commands carry x-tenant-id for the destination and x-nexus-signature containing HMAC-SHA256 hex of serialized JSON in transmitted field order. Send pairId, epoch, actorId, requestId (new UUID), issuedAt (UTC, 90 second tolerance), operation, accountId and payload. A retry uses a new requestId and identical intentId and fields.

| Recipient | Command | Payload | Result |
|---|---|---|---|
| Desk /api/v1/crm-bridge/command | summary | page, limit | Case number, status, priority, timestamps and total |
| Desk | create | intentId, subject, description, priority | Native case and receipt |
| CRM /api/v1/desk-bridge/command | account | Empty object | Account name |
| CRM | referral | intentId, caseId, reason | Referral ID and current decision |

Open Accounts → Support Tickets in CRM. An assigned viewer must be able to read the account and tickets. The default super admin and admin can read, create and review. Sales managers can read and review. Customer success can read and create. Sales reps, finance, marketing and read-only users have no default access to these connected actions. The explicit grant is also required. Acceptance links to an existing deal owned by the reviewer on that account. The UI shows the oldest 50 pending referrals and loaded deal choices. Receipt recovery lists the oldest 20 uncertain case submissions. Retry an uncertain create in the same tab with identical details. If the tab was lost, reconcile before refiling. Never switch writers during an outage.

Service lines require explicit finance verification. Serialized fulfillment alone cannot establish commissioning. The separate equipment channel requires explicit approval.

## Checks

- Set CRM_DATABASE_URL to disposable loopback PostgreSQL database desk_test. Build shared packages, generate the client and apply the schema. Run `pnpm exec tsx services/crm-service/scripts/desk-acceptance.ts`. This exercises Fastify with JWTs, PostgreSQL and intercepted outbound HTTP. Audit publishing is disabled in the fixture.
- Run `node --test scripts/qa/desk-pair.test.mjs scripts/qa/desk-reconcile.test.mjs`. For a private snapshot run `node scripts/qa/desk-reconcile.mjs snapshot.json` using [the fixture](../../scripts/qa/desk-reconcile.test.mjs). Select current CREATE receipts and join Desk receipts to native tickets by tenant and ticket ID for requesterId. Preserve original deadlines, visibility, history and attachment digests. Use integer strings with currency scale and attribution version. Save aggregate results for unlink. Records omitted by both exports cannot be detected.
- Run the Desk smoke with NEXUS_CRM_BRIDGE_MODULE pointing to the CRM adapter source. See Desk docs/crm-bridge.md. This verifies code contracts with intercepted transport. Deployed browser, broker, business and operational certification remain separate.

## Findings and release evidence

| # | Priority | Finding | Work and remaining acceptance |
|---|---|---|---|
| 1 | P0 | Desk read scope | Scoped customer reads and requester checks. Repeat with live portal sessions and tenants. |
| 2 | P0 | Account, contact and requester identity | Explicit mappings only. Multi-contact resolution and reversible merges remain open. |
| 3 | P0 | Two case writers | Receipt recovery works across reloads. Customer portal convergence remains open. |
| 4 | P0 | Event durability | Native outbox changes and receipts. Broker replay and crash drills remain open. |
| 5 | P0 | Response clocks and surveys | Status handling updated. Verify holidays, CSAT and reopen in live queues. |
| 6 | P0 | Commercial posting | Verified service line guard. Invoice, tax, credit and reversal reconciliation requires Finance. |
| 7 | P0 | Desk deployment evidence | No staging deployment attempted. Check credentials, component inventory, restore and rollback. |
| 8 | P0 | Privacy and plan boundaries | Explicit grants and roles. Live plan revocation, exports and privacy workflows remain open. |
| 9 | P0 | Contract completeness | Desk DTO changes. Verify generated clients and backward compatibility. |
| 10 | P1 | Equipment provenance | Signed equipment intake, swaps, returns, warranty and schedule updates. Verify broker delivery and commissioning. |
| 11 | P1 | Maintenance completion | PPM correlation work. Verify equipment and checklist completion with a live broker. |
| 12 | P1 | Portfolio visibility | CRM queue ordering changes. Recheck deep paging as real users. |
| 13 | P1 | Synchronized administration | Pairing tools, account disconnect, receipt recovery and asset delivery status. Dual approval and aggregate lag console remain open. |
| 14 | P1 | Handoff after customer updates | Review decisions visible in Desk. Suppression and renewal attribution remain open. |
| 15 | P1 | Health and analytics | Shadow checks. No combined production health or revenue dashboard. |
| 16 | P1 | Capacity and combined recovery | No combined load or recovery evidence for this candidate. |
| 17 | P2 | Navigation and vocabulary | Contextual panels. Full bilingual mobile and accessibility acceptance outstanding. |
| 18 | P0 | Desk ticket reporting integrity | Desk projection work. Replay and compare against the live reporting store. |

## Release gates

### 0. Inventory and release safety

Two native golden paths on independently deployed products. A validated restore and a documented change owner. Block if CD or customer isolation fails.

Rollback — No pairing. Keep both current standalone installations unchanged.

### 1. Repair native contracts

Real browser, database and broker fixtures with native producers. No synthetic envelope fields. Fix drift before connecting either data set.

Rollback — Release local repairs independently behind service flags. Revert code with additive columns left intact.

### 2. Pairing and authorization

Test CRM-only, Desk-only, combined and disconnected sessions with different tenant IDs. Refuse expired, mismatched, revoked and missing permissions.

Rollback — Revoke pairing epoch, disable synchronization, preserve local records and a minimal audit trail.

### 3. Read-only customer context

Customer cohorts reconcile. Correct empty, denied, unavailable and stale states. A newly revoked viewer cannot see cached protected entries.

Rollback — Hide connected panels. Stop refresh and invalidate projections. Neither native workflow changes.

### 4. Create and route new cases

Timeout after commit, retry, requeue, transfer, merge, attachment, SLA, notification and CSAT tests produce one durable outcome. CRM-only and Desk-only still pass.

Rollback — Route future cases to the prior writer. Keep existing Desk cases there. Reconcile ambiguous commands before any reassignment.

### 5. Order to service and back

Partial shipments, returns, expired coverage, denied quotes, corrected invoice, duplicate delivery and two-currency close pass with Finance approval.

Rollback — Stop new commercial commands. Keep financial history immutable. Reverse with approved compensating entries only.

### 6. Legacy migration and reporting

Equal counts, traceable exclusions, original due times, permissions, attachment digests and monetary totals. Zero duplicated outbound actions. Compare signed metrics.

Rollback — Freeze affected cohort. Reverse routing only after reconciling post-cutover edits. Retain aliases and immutable source anchors.

### 7. Certification and rollout

All applicable pilot gates signed. Start with one test tenant and one queue. Expand by named cohort after a full operating cycle with no unexplained discrepancies.

Rollback — Halt expansion on any tenant mix-up, missing case, lost note, duplicate charge, clock reset or unapproved send. Use the last healthy route and reconcile before restart.

## Paired acceptance checklist

- [ ] **CRM standalone** (CRM rep and Finance). No Desk installation, no DNS or integration secrets. Create a lead through collection and open a native ticket. CRM completes without a Desk call. Existing API clients and links still work.
- [ ] **Desk standalone** (Desk agent and customer). No CRM installation. File, route, reply, resolve, reopen and survey a case. Local contacts and support policy work. No dependency on CRM availability.
- [ ] **New connection** (Two super admins). Pair organization A with organization B and reject a third pending grant. Only the confirmed pair can exchange authorized data. Separate terms and seats enforced.
- [ ] **Scope change** (Admin and agent). Remove a help desk role while CRM and Desk tabs and an export are open. Recheck reads, cached detail, downloads, search, generated reports and scheduled send. No previously granted content is served on the next request.
- [ ] **Customer privacy** (Two external buyers). Use two buyers in one company and another tenant. Mix shared email, former employee and individual account. Separate personal and delegated account access. No list, count, note, survey or attachment crosses scope.
- [ ] **Missing identity** (Support and sales). An anonymous inbound request and a CRM record without an email meet a required Desk email field. Hold for appropriate intake, never supply a fabricated email. Local case survives and remains findable.
- [ ] **Existing data** (Data steward). Import two records with the same email, an account merge and then a split. Ambiguities reviewed, stable aliases retained, prior case visibility preserved.
- [ ] **Read failure** (All viewers). Disconnect customer summary source, then return 403, 404 and a genuine empty list separately. Unavailable, denied, missing and zero are distinguishable. No optimistic health or access inference.
- [ ] **Create and retry** (Sales rep). Submit from account then lose HTTP response after Desk commits. Retry same intent and conflicting payload. One case, one stable receipt, conflicting request rejected. Backlink and agent assignment agree.
- [ ] **Portal convergence** (Portal and agent). Post one reply with an attachment. Replay notification and internal note separately. One permitted public response. No private note, token or duplicate outbound email.
- [ ] **Queues** (Support lead). One overdue ticket at 101 and 501. Transfer to another department, then pause, resume and reopen. Authorized queue and deadlines agree. One breach and one new cycle. Historical agent credit retained.
- [ ] **Approval and risk** (Manager and seller). Move a renewal with an unresolved restricted case. Review a Desk-originated referral twice. Only entitled summary visible. One reviewed opportunity. No private customer text.
- [ ] **Connected devices** (Ops and field technician). Accept two units in separate batches, send duplicate carrier update, replace one and move its site. Exact serials, custody, service history and coverage conserved. One current maintenance schedule per covered unit.
- [ ] **Warranty and service** (Warranty owner). Test approved, expired, rejected and unknown coverage. Revoke approval after work is estimated. No unauthorized work starts. Every decision traces to a dated contract and policy version.
- [ ] **Payment** (Finance and Desk lead). Process a paid service already covered by a deposit. Replay completion and issue a partial credit in KWD. One authorized charge at three-decimal precision. No duplicate invoice. Distinguish posting, payment, credit and receipt.
- [ ] **PPM** (Technician). Complete visit with no checklist, then submit valid evidence twice after an offline session. No premature close. One completed order and one next due date. Conflict retained for review.
- [ ] **Consent** (Marketing). Buyer has opted out. Support ticket and service resolution arrive while a campaign is queued. Only permitted service notices. No additional campaign enrollment or duplicate contact.
- [ ] **Analytics** (Read Only and BI). Reconcile opened, resolved, reopened and merged tickets and service profitability with a stale stream and late event. Totals by source and currency agree. Unknown status remains visible. No count twice during migration.
- [ ] **AI** (Agent, seller and approver). Summarize public replies plus a case with internal notes and revoked access. Evidence links and timestamp present, no private inference. Suggested action requires receiving policy approval.
- [ ] **Resilience** (Platform). Crash after source commit, crash after destination commit, reorder events, redeliver and quarantine an incompatible event. No lost canonical writes. One business effect. Replay gaps fixed by authorized refresh. Unrelated tenants continue.
- [ ] **Unlink** (Two tenant admins). Unlink during pending estimate, then reconnect with a different organization. Old epoch cannot replay. Revoked summaries disappear. Each system retains only permitted local records.
- [ ] **Migration and backout** (Data operations). Move a synthetic cohort with comments, paused clocks, CSAT, private files and ledger adjustments. Reverse after a new reply. All links, hashes, counts, authors, deadlines and financial totals reconcile. No outbound side effects. Reply preserved.
- [ ] **Scale** (SRE and support lead). Run current CRM workload plus realistic concurrent Desk workload and event backlog. Interrupt broker and restart workers. Record CPU, memory, p95, p99, errors, effect counts and lag per tenant. Meet agreed targets and no tenant crossover.
- [ ] **Disaster recovery** (Independent operator). Restore CRM, Desk and connection ledgers to different points on alternate infrastructure with separate key custody. Reconcile watermarks before writes. Prove signed-in reads, jobs, attachments and no duplicate financial or message effects.
- [ ] **Accessibility and usability** (All eight CRM personas plus Desk roles and external buyers). Repeat the same tasks in English and Arabic, keyboard, narrow screen and physical offline device. Compare unaided baseline and new workflow. Independent sign-off with measured times, mistakes and abandonment. No user must retype a verified customer identity.

## Contact and billing rollout

For multiple requesters replace the link's requesterId and requesterEmail with a requesters array. Each entry requires confirmed=true, contactId, requesterId and requesterEmail. Use a fresh grant epoch after changing a mapping. Never transfer an old epoch to a replacement contact. Deploy the CRM DeskReceipt contact migration first. The CLI rejects repeated people and shared inboxes within a tenant. CRM receives only confirmed local IDs. A CRM operator also needs permission to read the contact. When a contact moves or is removed, leave their old cases in Desk and review the grant before reconnecting. CRM discards the free text when a referral is decided.

Service estimates can start from a native ticket or a linked Desk case. To enable a linked estimate, grant both summary and service-case. Use an account and contact with valid CRM identifiers and a visible open deal. The sales manager opens Support Tickets, selects the confirmed buyer and follows Service estimate. Finance verifies the requester, account, case, grant epoch and agent access on the server. A duplicate estimate must return the existing quote or a conflict. A new epoch needs explicit reconciliation before releasing historical work. Select a deal for the same account, obtain customer acceptance, fulfill the order and resolve the ticket. A separate approver with ticket access must release billing against those terms. Verify the invoice, payment and any credits on the same order. Do not convert a remote case to a second native ticket to trigger billing.

## Findings register

These observations include a synthetic private deployment. Keep each release gate open until its deployed acceptance scenario has evidence.

| # | Finding | Current evidence and remaining work |
|---|---|---|
| 1 | Desk read scope | Scoped Customer360, portal and staff reads tested locally. Repeat through the deployed gateways. |
| 2 | Account, contact and requester identity | Named contact selection and confirmed mappings on both sides. Transfers and mergers need new grants. No automatic lineage or split. |
| 3 | Two case writers | CRM native tickets and Desk cases retain separate authorities. No tested migration cutover. |
| 4 | Event durability | Lost create recovery and replay tested locally. Unattended reconciliation across interrupted deployments remains open. |
| 5 | Response clocks and surveys | Desk owns service clocks. CRM escalation and survey outcomes remain open. |
| 6 | Commercial posting | Native and linked estimates, independent release, paid invoice and credit replay exercised. Deposit offsets and cancelled estimate replacement remain open. |
| 7 | Desk deployment evidence | Isolated portal, staff and CRM services exercised. Production topology still needs explicit portal and Customer360 deployment. |
| 8 | Privacy and plan boundaries | Desk subscription suspension denies both directions. Confirm individual seat changes and cross-product privacy jobs separately. |
| 9 | Contract completeness | Signed private HTTPS peers exercised. Verify rolling upgrades and previous clients. |
| 10 | Equipment provenance | Signed intake and commissioning with duplicate protection. Confirm the warranty start policy in the pilot. |
| 11 | Maintenance completion | Maintenance evidence UI wired. Verify completed work through billing and coverage. |
| 12 | Portfolio visibility | Customer view distinguishes partial availability. Cross-account portfolio reporting remains open. |
| 13 | Synchronized administration | Disconnect and expiring grants available. Independent approval and rotation use an offline operator workflow. No self-service console. |
| 14 | Handoff after customer updates | Public replies and files are scoped by contact. Live push and outage recovery for replies remain open. |
| 15 | Health and analytics | Account referral counts and wait time available. Combined service health and SLA analytics remain open. |
| 16 | Capacity and combined recovery | No independent combined capacity or off-host restore result. |
| 17 | Navigation and vocabulary | Named contact selection and field navigation tested in isolation. Bilingual, keyboard and offline device acceptance remain open. |
| 18 | Desk ticket reporting integrity | Local replay coverage exists. Production source parity and delayed event reconciliation remain open. |

## Deployed regression check

Run `NEXUS_ACCEPTANCE=pilot26 python3 scripts/qa/desk-deployed.py` only from the private acceptance working directory on the disposable test host. This probe creates real synthetic cases and public replies. The auth and CRM APIs must be on loopback ports 57300 and 57301. Use isolated crm26 and desk26 tenants, the confirmed acme26 fixture and the pilot role addresses at example.test. Store the generated password outside Git at keys/test-password with owner-only permissions. Customer Success needs explicit shares for the test account and contacts. The probe signs in with the standard role manifest and checks both positive and negative cases.

The pilot used two different managers for quoting and release. One paid USD order was verified with a synthetic bank transfer, credit, reversal and retries. This does not prove buyer e-signature, real money movement or prepaid coverage. Keep the broader checklist above open for independent business acceptance.

## Deposit and warranty release checks

Use the Desk warranty and ticket builds together. Apply the finance service advance migration before restarting Finance. Set DESK_BILLING_SECRET to the same independently generated, private value of at least 32 bytes in CRM and Finance only. The internal billing projection also requires the standard service credential. The signature binds time, tenant, account, case, contact and requester. Requests outside 30 seconds are rejected. Verify time synchronization. No requester can use this endpoint to read customer messages.

Only approved draft service invoices accept confirmed bank evidence. Use an independent reviewer with invoice void permission and an audit reason. Pending evidence must be verified or cancelled before issue. Verified advances apply when the invoice is issued. New service work requires the warranty and resolution snapshot to remain valid. Reassess older estimates without that snapshot. These controls do not connect a bank or issue a refund.

### Private drills

The scripts below are specific to the disposable pilot26 private deployment. They rely on its private login helper, Compose services, and synthetic fixture identifiers. Never supply a live database or a customer's credentials.

- Run `NEXUS_ACCEPTANCE=pilot26 python3 app/desk-cycle.py` to copy the CRM database into a randomly named scratch database, exercise contact removal, reassignment, disconnect and stale grant denial, then drop only that disposable copy. Reads use the actual Desk peer. The peer must contain the pilot message and clean image.
- Run `NEXUS_ACCEPTANCE=pilot26 python3 app/desk-operations.py load` for the bounded mixed-role sample. Use `restore` instead of `load` for the offline restore and rollback rehearsal. Use independent infrastructure for formal capacity and disaster recovery evidence.
- Run `services/crm-service/scripts/desk-acceptance.ts` with the local desk_test database to check the separate billing signature, removed contact, duplicate request and revoked grant boundaries against the Fastify routes.

These drills supplement the original matrix. External payment verification, a full cutover, physical offline field work and independent human acceptance still require separate evidence.

## Pilot 35 follow-up

The [business task ledger](pilot35-80-task-rerun.csv) covers 20 role journeys in English and Arabic with two interface versions. The [finding ledger](pilot35-17-findings.csv) separates end-to-end evidence, narrower checks and outstanding acceptance. The previous UI produced 14 passes, 12 partial results and 14 blockers. The candidate produced 30 passes, 10 partial results and no blocked tasks. Each language contributed 15 candidate passes and five partial results.

These were automated browser, API and disposable database exercises. Both interfaces shared synthetic services that were updated during the test, so this cannot measure a causal productivity lift. The CRM administrator and Desk super administrator exercises used isolated restoration for destructive operations. The agent used a mobile browser emulator. The auditor used keyboard controls. The customer verified enrollment using a local delivery sink. Independent human approval, assistive technology, hardware and external delivery remain outstanding.

Deploy the CRM system-role migration and the Desk Auth migration before the updated web clients. Keep custom role overrides intact. Sign in again to receive new permissions. On a disposable PostgreSQL cluster use separate loopback databases named with the qa_ prefix for CRM, Campaign and Communications, then run `services/comm-service/scripts/consent-acceptance.ts` with tsx. The test sends exclusively to an in-memory sink. Expect one permitted campaign, two suppressions, a service reply to the withdrawn contact, and no duplicate after replay.

Run both sides of the renewal contract together. Require the correct buyer message at submission and at review. Confirm seller access cannot reveal restricted case history. Verify the finance-only projection, revoked draft hold and the absence of issuance, payment or submission events. A passing pilot does not authorize activation of payment, telephony or tax providers.
