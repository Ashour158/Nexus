# CRM and Desk acceptance review 39

**Hold for integrated acceptance.** This is the engineering delta from [review 38](acceptance-38.md). An entry in the evidence column does not close the corresponding business requirement. The last column defines what still blocks sign-off.

## What was exercised

The isolated pilot used synthetic tenants, a temporary PostgreSQL instance, Redis, a dedicated Kafka cluster, CRM and Desk web builds, and a private TLS proxy for the linked session checks. Several services used a copy of the earlier synthetic pilot. Planning, Reporting, Incentives and Email Sync started without production business data. The buyer portal used the existing web client and a rebuilt API with the credential-version migration. No vendor credentials, tax submissions, email deliveries or live payments were used.

- The account register started empty. The Super Admin browser checked the existing accounts, repeated the check, archived a reference, reloaded, restored it and verified the same number after reload. The initial pass finished with 175 distinct references, one restored and none left archived.
- Two RFQs were created using the stored deal, buyer and product selectors. Each went through submission, review, readiness and conversion. Both resulting quotes reopened and matched the source tenant and deal in PostgreSQL. The first conversion exposed missing reference registration. After the correction the second RFQ and its resulting quote each received a reference with a source number. No supplier was contacted.
- A private deal report grouped by status returned 34 open deals, matching the active records in the CRM database. The CSV showed 34, the XLSX downloaded and the saved report reopened. This verifies one grouped dataset. It does not establish spreadsheet cell fidelity for all data types.
- In the linked fixture, the same employee received HTTP 403 before invitation and while pending, signed in to Desk after accepting, opened and reloaded Tickets, then lost access on reload and received 403 on a new login after revocation. The CRM link used a reserved HTTPS domain. The test opened the local Desk origin directly. No public SSO handoff was tested.
- The first linked test exposed an authentication failure after login. Desk now awaits the database query inside the tenant scope. Independent regressions cover five additional lazy reads in Portal, Community and Knowledge Base.
- Missing Kafka topics in the isolated cluster caused four synthetic login events to fail. After provisioning the topics and manually requeuing those four rows, the relay published all four. Production topic bootstrap and alerting must be verified separately.
- Eight CRM profiles were changed, reloaded, restored and reloaded again. The focused English walkthrough covered 39 CRM and 20 Desk pages. It included nine standalone staff personas, the expected customer denial and two buyer portal logins. These are checks of selected actions, not complete role journeys.
- The first browser sweep found an incorrect SLA port, mixed authentication versions for notifications, a stale buyer portal Prisma client, unavailable services and a legacy staff ID rejected by the activity list. The candidate uses matching services and a regenerated portal client. Legacy staff may filter by their own signed identity. Assignments retain the existing ID restrictions.

## Follow-up on the English builds

- The latest focused pass exercised eight CRM roles across 39 pages. All eight saved, reloaded and restored their profile. Nine standalone Desk roles opened 20 pages. Two buyers authenticated in the portal and the customer role was refused staff login. In linked mode the invite, acceptance and withdrawal checks passed again. These checks preceded the final Finance repair change, which was tested separately.
- The first owner transfer returned 422 for an imported staff ID. CRM now checks active owners through the signed tenant directory. The Super Admin reassigned a contact and restored the original owner, with a reload after each write. A sales rep also created business and individual accounts inline. On the final web build the rep and Super Admin each saved and reopened a contact of each type. PostgreSQL confirmed both business and both individual records linked within the tenant.
- The earlier account picker offered an opaque Desk renewal account that correctly returned 403 on detail access. Ordinary intake now excludes these keys and preserves the separate grant check. Contact call history returned 401 from an older communications service. With a separate copy of the communications runtime using matching authentication, a fresh database and providers disabled, call history returned 200. This tests retrieval only. Provision matching service authentication before rollout.
- RFQ repair initially returned 503 because the generated Finance delegate is named `rFQ`. A cold Finance restart also produced a transient gateway error before service readiness. After startup, the Super Admin replay covered both RFQs and the Finance collections. The register finished with 189 distinct codes for 189 entries, including 6 accounts, 14 contacts, 2 RFQs and 14 quotes. Two entries had restoration timestamps and none remained archived. Tasks were empty. Source record retention, automatic outage recovery and the four other service collections still need separate verification.

## English CRM route sweep

Eight personas visited all 70 distinct static destinations in the CRM module registry. The first run required rechecks of 34 role and page combinations including slow first renders, access messages and backend failures. After rechecks, 543 observations showed page content and 17 showed access messaging. No observed API or BFF request remained at HTTP 400 or higher on the sampled navigations. This was a short browser probe. It did not check every hidden action, nested page, background job, field or permission. Confirm the intended access matrix before launch. The sweep preceded the final RFQ numbering and owner selector changes.

See [role and destination matrix](acceptance-39-routes.csv). An access message may be the correct outcome for a particular role.

## Findings and acceptance gates

| ID | Evidence or change | Remaining acceptance |
|---|---|---|
|1|Register repair in six services for 16 collections including RFQs, a bounded cursor, role checks, and safe retries. Verified accounts 6, contacts 14, leads 2, deals 34, activities 78, RFQs 2, quotes 14, orders 26, products 3, contracts 1 and invoices 9.|Populate tasks and remaining services. Prove automatic recovery during an outage, import parity and full record retention. Archiving a reference leaves the source record unchanged.|
|2|Report fields use names, and business rule inputs use structured controls.|Review every editor and remaining technical fields as a non-developer.|
|3|Personal quota coverage, missing rates and forecast navigation improved.|Reconcile every dashboard with role-specific populated data and obtain design approval.|
|4|Existing template and mapping controls, plus repair of imported records.|Exercise sample files, invalid rows, corrections and replays for every entity.|
|5|The rep and Super Admin each saved and reopened contacts of both types.|Convert leads and check inherited account details for each mode.|
|6|Prior authenticated documents and linked quotes remain in place.|Exercise real storage upload, access changes and revisions.|
|7|Monotonic numbering controls and preserved source numbers.|Prove quote numbering under concurrent conversion, import and reset attempts.|
|8|Separate discount request screens remain available.|Demonstrate rejection, revision, approval and propagation into final price.|
|9|Word table editing and rendering checks.|Compare complete customer templates and generated documents.|
|10|RFQ conversion and valid price book checks improve quoting.|Verify taxes, margin, discounts and output across currencies in the browser.|
|11|Period alignment, coverage and missing exchange-rate feedback.|Reconcile the forecast to accounting data by currency and owner.|
|12|Quarterly and annual quotas and read-only past periods.|Publish, reassign and verify actual progress for a team.|
|13|RFQ owner scope on both paths, send permissions, version checks and two successful browser conversions.|Exercise buyer submission, award and downstream order in one run.|
|14|Editable DOCX table round trip.|PDF import, embedded images and complex Word layouts are outstanding.|
|15|Reproduced HTTP 422 on an imported owner. A Super Admin reassigned a contact, reloaded, restored the previous owner and reloaded again. The directory filters active staff by contact permissions. Direct and bulk reassignment check the target.|Confirm sharing changes with old and new owner sessions.|
|16|Full-page contact mode and account controls.|Persist custom fields and test duplicate resolution and keyboard access.|
|17|Meeting attendees, location, reminders and scoped access tested with provider fixtures.|Confirm actual deliveries, time zones and field-device consent.|
|18|Visit arrival, duration, checkout and private outcome handling tested.|Verify real GPS, denial and offline recovery.|
|19|Provider acknowledgement required and blind retries removed.|Verify invitation deduplication with a real group and calendar.|
|20|Price books now reject expired, future and mismatched selections. Changes and events commit together.|Add independent per-currency SKU pricing and complete goods and service lifecycle acceptance.|
|21|Kit and import capabilities from review 38 remain.|Import a kit, quote it and verify optional components and inventory.|
|22|Existing subscription rollback tests and nine invoice references.|Verify issuance, settlement, cancellation and recurring reconciliation.|
|23|Contract value and register checks.|Execute an agreement through renewal, expiry reminders and ownership changes.|
|24|Created, ran, exported and reopened a saved deal report.|Verify other sources, schedules and sharing scopes.|
|25|Dataset grouping and protected fields tested with 503 records.|Prove large-data freshness, scheduled delivery and permissions in a populated deployment.|
|26|Workflow event handling and tenant-scoped rule previews, including signed roles.|Verify real triggers, retries and exactly one downstream effect.|
|27|Stage matching, replay suppression, timed waits, branching, pause and resume tested using an in-memory store and event transport.|Verify live Kafka, restart recovery and actual delivery.|
|28|Linked employee access tested against real CRM and Desk Auth APIs.|Prove CRM ticket creation through Kafka, assignment, reassignment and customer notification.|
|29|SLA editor event names and warning race corrected. Both administrator screens opened against the rebuilt service.|Demonstrate escalation and working-hour deadlines on a real ticket.|
|30|Profile save and restore checks and activity visibility enforcement.|Verify reporting-line and restricted-field changes between employees.|
|31|Currency screens and currency-aware price validation.|Reconcile a newly created currency across transactions, forecasts and reports.|
|32|Prior company or business-line registration controls.|Prove provisioning and removal across independent tenants.|
|33|Company and territory editors and existing assignment logic.|Validate geographic conflicts, staff movements and sharing changes.|
|34|Linked agent eligibility, acceptance, active access and withdrawal verified.|Verify department transfers and re-invitation across real sessions and a complete permissions matrix.|

## Repeatable checks

Use a disposable synthetic pilot only. The browser scripts read their fixture password from standard input and use loopback ports 57500 through 57502. Never point these scripts at a customer environment. Use a different standalone Desk tenant or isolated configuration before switching to invitation-only mode.

- Run `scripts/qa/pilot-role-check.cjs` with `PILOT_LANGUAGE=en` and `PILOT_WALK=1`. Profile writes and register repair require explicit isolated fixture flags.
- Run `scripts/qa/pilot-linked-desk.cjs` with `PILOT_FIXTURE=isolated-service-fixture` and a single mapped Service employee. It changes and then revokes the grant.
- Run `scripts/qa/pilot-register.cjs` and `scripts/qa/pilot-report.cjs` with `PILOT_FIXTURE=isolated-sales-fixture`. They change the filing register and create a private report.
- The same sales fixture runs `scripts/qa/pilot-modules.cjs` with role names as arguments. This samples route loads and API responses. An access-denied screen needs comparison with the approved permissions matrix. A rendered page does not prove business completion.
