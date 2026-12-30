# Nexus CRM and Desk | English acceptance review 38

**Release decision — Hold.** The work covers all six areas. No phase has passed all of its release criteria.

[CRM review 450](https://github.com/Ashour158/Nexus/pull/450) · [Desk review 9](https://github.com/Ashour158/Nexus-Desk_vnew/pull/9)

## What the results cover

The rebuilt CRM and Desk staff web applications ran on a private network. CRM Auth used a temporary copy of synthetic acceptance data. The planning and reporting services used separate fresh databases. Other services and the existing buyer portal include older versions. Blank data proves connectivity only. A page check verifies the specified interactions and detects selected network errors, without certifying every operation on the page.

The tests used 8 CRM roles, 9 standalone Desk staff roles, a customer expected to be denied staff sign-in and two portal buyers. Customer sign-in to the staff console returned 403 as expected.

## Browser evidence

|Surface|Role or fixture|Sign-in HTTP|Result|Page checks passed|Profile saved and restored|
|---|---|---|---|---|---|
|crm|super_admin|200|Pass|9 / 9|Yes|
|crm|marketing|200|Pass|2 / 2|Yes|
|crm|admin|200|Pass|9 / 9|Yes|
|crm|finance|200|Pass|2 / 2|Yes|
|crm|sales_manager|200|Pass|6 / 6|Yes|
|crm|customer_success|200|Pass|2 / 2|Yes|
|crm|sales_rep|200|Pass|6 / 6|Yes|
|crm|read_only|200|Pass|2 / 2|Yes|
|desk|super_admin|200|Pass|3 / 3|—|
|portal|buyer1|200|Pass|—|—|
|desk|admin|200|Pass|3 / 3|—|
|portal|buyer2|200|Pass|—|—|
|desk|manager|200|Pass|2 / 2|—|
|desk|team_lead|200|Pass|2 / 2|—|
|desk|senior_agent|200|Pass|2 / 2|—|
|desk|agent|200|Pass|2 / 2|—|
|desk|junior_agent|200|Pass|2 / 2|—|
|desk|approver|200|Pass|2 / 2|—|
|desk|read_only_auditor|200|Pass|2 / 2|—|
|desk|customer|403|Pass|—|—|

All 38 CRM and 20 Desk page checks passed. All eight CRM profiles retained a temporary bio change across reload and the test restored the original field value. The pilot selects Reject non-essential before interacting with forms because the privacy notice can cover Save. A separate super-admin and Service employee walkthrough returned HTTP 200 on invitation, acceptance and revocation. The launch link appeared without credentials and was removed after revocation. Its destination was a reserved test domain. This does not verify an actual linked Desk login. A separate paired authorization check used a real CRM HTTP endpoint with PostgreSQL and a Desk identity fixture. No external customer messages, payments or tax filings were tested.

Page checks vary by role. Admins covered currencies, product catalog, saved reports, Command Center, forecasting, ticket intake and individual versus business contact modes. Sales checked deals, quotes, forecasts and contact modes. All CRM roles were asked to open profile and notifications. Desk staff opened profiles and tickets. Administrators also opened SLA settings. Portal checks verify sign-in and reload.

## Engineering checks

- The tenant guard found no new violations. The event contract scan accounted for 318 publishers and 826 handlers without an unconsumed or unpublished registered event.
- PostgreSQL drills covered a last-seat race, grant replacement, transfer and return, setup concurrency, activity recovery, account timestamps, product kits, and retry after a rolled-back subscription. The failure event contains a quote reference and a category and omits exception details.
- The CRM regression run passed 139 tests with one database-dependent case skipped. That case and the activity retry drill then passed against a separate, migrated PostgreSQL database.
- The Desk team ran 75 SLA service tests and seven frontend checks, plus 19 department tests and two tests of workspace identity. Test runs can overlap. These counts should not be summed as unique acceptance scenarios.

## Six workstreams and remaining acceptance criteria

| Workstream | Finding numbers | Next acceptance milestone |
|---|---|---|
|Governance and organization|1, 2, 7, 30–34|Recover archived records with stable references and correct staff visibility.|
|Sales and field work|5, 6, 15–19|Convert both customer types and complete a real visit with permissions and timing verified.|
|Commerce|8–10, 13, 14, 20–23|Convert an approved quote, issue an invoice and reconcile a cancellation.|
|Decision support|3, 11, 12, 24, 25|Reconcile a populated dashboard and scheduled report to source transactions.|
|Data exchange and automation|4, 26, 27|Import corrected records, trigger each path and prove exactly one intended action.|
|Support|28, 29, Service part of 34|Verify the real linked agent session from invitation to revocation and the ticket SLA consequences.|

|#|Priority|Finding|Implementation or evidence|Still needed for acceptance|
|---|---|---|---|---|
| 1 | P0 | Record references and archiving |Monotonic starting numbers and admin controls tested|Guarantee codes for imports, retried writes and backfill. Demonstrate archive and restore.|
| 2 | P1 | Technical fields |Workflow preview separates developer JSON from business inputs|Remove remaining pasted identifiers and technical inputs in other editors.|
| 3 | P1 | Dashboards |Personal progress and dashboard regressions|Role-by-role drill-downs with live sales data, accessibility and layout approval.|
| 4 | P1 | Imports |Import templates and mapping regression tests|Run each entity import including partial corrections and safe retries.|
| 5 | P1 | Individual and business leads and contacts |B2B and individual picker and creation flow|Persist and convert both kinds across roles and verify related data.|
| 6 | P1 | Deal documents and quotes |Authenticated downloads on four detail screens and linked quotes on deals|Verify uploaded content, permissions and revision lifecycle with actual object storage.|
| 7 | P0 | Quote numbering |Starting sequence controls and quote guards|Verify concurrency, reset restrictions and duplicate protection on existing tenants.|
| 8 | P0 | Discount requests (DRQ) |Discount request workspace and approval component|Run authorized request through rejection, revision, approval and final pricing.|
| 9 | P1 | Quote template editing |Layout editing and preflight|Approve generated commercial documents against source templates.|
| 10 | P1 | Quote workspace |Product sales windows and kit selection in quotes|Verify editable pricing, taxes, line discounts and template output in browser.|
| 11 | P0 | Forecast |Authenticated forecast connections and period checks|Reconcile data from deployed CRM, planning and analytics services.|
| 12 | P0 | Planning and quotas |Personal progress calculations and prior quota update checks|Edit plan, publish, reassign and reconcile each user’s dashboard.|
| 13 | P0 | RFQ |Buyer and multi-line product request form|Prove submission, award and order conversion.|
| 14 | P1 | DOCX and PDF templates |Limited editable DOCX exchange|PDF upload, image fidelity and complex Word layouts remain incomplete.|
| 15 | P0 | Contact reassignment |Bulk permission and contact service checks|Verify old and new owner visibility after browser reload.|
| 16 | P1 | Contact creation |Full-page creation form with individual and business modes|Persist custom fields, validate duplicate behavior and keyboard navigation.|
| 17 | P1 | Activities |Visit inputs, participant selection and time controls|Verify scheduling in different time zones and consent on real devices.|
| 18 | P1 | Activity completion |Arrival and completion controls|Validate denied GPS, checkout and audit trail on a physical device.|
| 19 | P1 | Event attendees |Participant and role group selection|Demonstrate invitation delivery and duplicate suppression across groups.|
| 20 | P1 | Product catalog |Sales dates enforced in pricing and product forms|Complete independent per-currency pricing and goods versus services workflows.|
| 21 | P1 | Product import and kits |Product imports and database-tested component kit lifecycle|Verify bulk import and kit quoting together, including optional components.|
| 22 | P0 | Invoices and subscriptions |Transactional order conversion and subscription events with rollback and retries|Reconcile recurring vendor billing, issuance, settlement and cancellation.|
| 23 | P0 | Contracts |Contract creation controls and linking|Demonstrate executed agreement with owner, clauses, expiry alerts and renewal.|
| 24 | P0 | Report builder |Report authentication, pagination and explicit errors|Validate builder authoring, saved execution and exports with full reporting services.|
| 25 | P1 | Analytics depth |Interactive top groups and filter linked to the table for the displayed page|Whole-dataset analytics, permissions, drill-through and freshness at scale.|
| 26 | P1 | Workflow automation |Stage selection and preview|Verify real events trigger exactly one intended follow-up.|
| 27 | P1 | Journey automation |Executable branch rules, fallback paths, wait and destination checks|Run timed enrollments through pause, re-entry, suppression and delivery.|
| 28 | P0 | Ticket creation and routing |Queue fallback and signed HTTP routing checks|Prove handoff from CRM through Kafka to the assigned Desk agent.|
| 29 | P1 | SLA policies |Consolidated SLA screens, business schedules, priority and historical timer protection|Demonstrate deadline and downstream escalation on a real ticket.|
| 30 | P1 | User profile |Employee profile saving, work attributes and privacy controls|Verify reporting line updates and restricted fields across real team members.|
| 31 | P0 | Currencies |Authenticated currency forwarding and conflict handling|Create currency, reload and reconcile transaction and reporting rates.|
| 32 | P1 | Tenant creation |Company or business-line registration and setup concurrency|Provision independent workspaces, verify isolation and lifecycle.|
| 33 | P0 | Company and territory setup |Territory editing, geography and assignments|Validate representative addresses, conflicting rules and actual employee reassignment.|
| 34 | P0 | Invitations and user management |Invitations with employee placement and scoped Desk eligibility|Prove end-to-end onboarding, removal, re-invitation and role changes on integrated services.|

## Release gates

1. Verify mandatory references and archive recovery for all creation channels, including bulk imports.
2. Reconcile order, invoice, payment and subscription ledgers with live integrations in vendor sandboxes.
3. Repeat the sales and support lifecycle on one deployment of both exact heads. Prove assignment, approval, escalation, reassignment and notification delivery.
4. Verify linked Desk enrollment, direct and refreshed session denial, tenant isolation and concurrent seat exhaustion.
5. Confirm forecast accuracy, scheduling, export, document fidelity, device location and accessibility with business owners.
6. Require independent business approval and final CI before merge.
