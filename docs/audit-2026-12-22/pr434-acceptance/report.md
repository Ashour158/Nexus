# Nexus CRM: acceptance report for PR #434

Build tested: `f46375314c330df4d26bab9c9bb191cc192a8031` on the public synthetic pilot, 23 December 2026. The staging deployment record confirms this build, and it was still the newest staging deployment at the end of the run.

## Decision

| Launch | Decision | Why | What would change it |
|---|---|---|---|
| Synthetic pilot | **GO** | Core selling, handoffs, approvals and one-order control work. Defects are known and no real money or customers are involved. | A cross-customer data leak or lost records. |
| Real-data pilot | **NO-GO** | Two critical money defects. Hidden fields, private contacts and consent are not fully protected. | Fix and retest the 2 critical findings, plus CLAUDE-001, 002, 009, 010, 011, 030, 032, 035, 036, 039, 040 and 042. Then connect and test real email in a sandbox. |
| Enterprise launch | **NO-GO** | All of the above, plus scale, single sign-on, provider connections and recovery are unproven. | Real-data pilot passed, all high findings closed, and the scale plan passed at the agreed marks. |

## Numbers

- **289 checks**: 258 carried out (125 PASS, 103 FAIL, 30 EXPECTED DENIAL) and 31 not carried out (8 BLOCKED, 23 UNTESTED).
- **83 findings**: 2 critical, 16 high, 39 medium, 26 low. 17 were seen by two testers.
- **730 page visits** across 8 roles in the inventory. These only show that a page opens; they are not counted as passes.
- Counts are not a pass rate. Reviewers looked for problems, so failures are over-represented.

## How this was done

Four AI reviewers (one lead, three specialists) used real browsers with separate sessions for each role. No human testers took part. This is not a blind test: the lead read the #434 code first. All data is fictional, in one new workspace labelled Claude-QA. Two checks used the page's own request from a signed-in session because the screen has no control for them; they are marked "API-assisted".

## PR #434 regression pass

| Part | Result | Notes |
|---|---|---|
| A. Repeat the same owner on a regulated deal | **PASS** | Approval and version unchanged in 5 repeats. The Deals list itself has no bulk owner action (CLAUDE-006). |
| B. Deal owner transfer | **PASS with one defect** | Cancel, confirm, access and notification work. The new owner then sees repeated error pop-ups (CLAUDE-008). |
| C. Two people with the same name | **PARTIAL** | The right person is stored. The assignee is not told (CLAUDE-002). Other pickers still show identical names (CLAUDE-004). Records 101 and 500 UNTESTED, as instructed. |
| D. Dashboards and exports around a handoff | **PARTIAL** | All totals match the source deals in three currencies. Hidden amounts show as $0 (CLAUDE-001). Performance UNTESTED. |
| E. Invoices page structure | **PARTIAL** | One main landmark, skip link and tab order work. The refusal message is wrong (CLAUDE-003). |

## Critical and high findings

### CLAUDE-020 · Saudi VAT is never charged for companies created on screen (critical)

- **Seen by:** SALES_MANAGER; rows L-68, T2-22; 6 repeats; two testers
- **Expected:** $150 tax, total $1,150
- **Actual:** $0 tax, total $1,000, shown as "Total including tax". The pricing step warns "No applicable tax rate configured"; "Run CPQ & continue" skips past the warning. The company form stores "Saudi Arabia", the tax form stores "SA", so they cannot match
- **Impact:** Every company created on screen is quoted and invoiced without VAT; tax is under-collected on real sales
- **Owner:** Finance engineering
- **Retest:** Company and rate for Saudi Arabia made on screen: expect $150 on the quote, buyer page, order and invoice; US buyer $0

### CLAUDE-028 · Double click on Save payment records the payment twice (critical)

- **Seen by:** FINANCE; rows L-76, T2-28; 3 repeats; two testers
- **Expected:** One $100 payment
- **Actual:** Two $100 payments; paid $250, balance $750. Single click was correct
- **Impact:** Books show money that was never received; customers are chased for too little
- **Owner:** Finance engineering
- **Retest:** Double click Save payment: expect one entry and one request

### CLAUDE-001 · Hidden deal amounts are shown as $0 (high)

- **Seen by:** SALES_REP; rows L-27; 4 repeats; one tester
- **Expected:** Clearly hidden everywhere
- **Actual:** Deal page and board show "$0"/"SAR 0"; list hides the cell but totals "$0"; dashboard "KWD 0"; Reports correctly show a dash
- **Impact:** A rep reads a real deal as worth nothing and can quote or forecast on a false number
- **Owner:** Web engineering
- **Retest:** Hide amount; every surface must say hidden, never 0

### CLAUDE-002 · Ticket assignee and ticket comments trigger no notification (high)

- **Seen by:** CUSTOMER_SUCCESS; rows L-22, T3-47; 9 repeats; two testers
- **Expected:** Notification
- **Actual:** None, for either person
- **Impact:** Support work waits unseen; response times slip
- **Owner:** Notifications engineering
- **Retest:** Assign a ticket, expect one notification that opens it

### CLAUDE-009 · A lead cannot be edited, and consent cannot be added later (high)

- **Seen by:** SALES_REP, SALES_MANAGER; rows L-41; 3 repeats; one tester
- **Expected:** Lead can be corrected
- **Actual:** No edit control anywhere. Import cannot map consent. Convert, Call and Email stay locked for "Consent: Needs data"
- **Impact:** Every imported lead is a dead end on its own page; reps cannot correct a phone or company
- **Owner:** Sales engineering
- **Retest:** Open an imported lead, record consent, convert it

### CLAUDE-010 · Converting from the list skips the consent check (high)

- **Seen by:** SALES_MANAGER; rows L-42; 2 repeats; one tester
- **Expected:** Same rule as the lead page
- **Actual:** Converted; company and contact created. The server accepted it
- **Impact:** The consent rule is bypassed by one click; records enter follow-up without recorded consent
- **Owner:** Sales engineering
- **Retest:** Convert from the list without consent, expect refusal

### CLAUDE-011 · Lead and task assignment sends no notification and creates no first task (high)

- **Seen by:** SALES_REP; rows L-44, L-75, T3-36, T3-38; 9 repeats; two testers
- **Expected:** Notification and linked task
- **Actual:** No notification for any lead or task; no task is created from the lead. The assigned task itself appears in the rep list
- **Impact:** New leads miss the first-touch deadline because the rep is never told
- **Owner:** Notifications engineering
- **Retest:** Assign a lead, expect a notification and a first-touch task

### CLAUDE-021 · Reps cannot create quotes when the amount is hidden (high)

- **Seen by:** SALES_REP; rows L-74, T2-05; 5 repeats; two testers
- **Expected:** Quote possible, or a clear access message
- **Actual:** Next stays disabled: "Could not load deal products. Please retry." Retrying cannot help
- **Impact:** A normal field rule stops reps quoting and gives the wrong reason
- **Owner:** Sales engineering
- **Retest:** Hide amount from reps, open New quote: expect an access message or a working form

### CLAUDE-029 · Approvers are asked to approve quotes they cannot see (high)

- **Seen by:** SALES_MANAGER; rows L-77, T2-09; 3 repeats; two testers
- **Expected:** Approver sees what they approve
- **Actual:** Customer "Unavailable in your scope", no quote link, no line items, no tax, error message; Approve is active and margin is shown
- **Impact:** Approvals are given blind
- **Owner:** Platform and permissions
- **Retest:** Approver from another team must see customer, lines and tax, or not be routed

### CLAUDE-030 · Invoices go out with no tax and no issuer, without a warning (high)

- **Seen by:** FINANCE; rows T2-21; 2 repeats; one tester
- **Expected:** Blocked or clearly warned
- **Actual:** Issued (SENT) with tax 0 and PDF "Issuer not configured"; no warning on the invoice screens
- **Impact:** Invoices without VAT or seller identity can go to a Saudi customer
- **Owner:** Finance engineering
- **Retest:** Send invoice with no tax rate / issuer

### CLAUDE-031 · Marketing journeys cannot be built (high)

- **Seen by:** MARKETING, SUPER_ADMIN; rows L-78, T3-22; 5 repeats; two testers
- **Expected:** Both offered
- **Actual:** "No available choices"; the picker and Command Center read two different lists
- **Impact:** Marketing journeys cannot be built on screen
- **Owner:** Workflow engineering
- **Retest:** Create and activate a journey from the page link; expect it in the picker

### CLAUDE-032 · A journey with no trigger enrolls every new contact (high)

- **Seen by:** SUPER_ADMIN; rows L-82, T3-25; 4 repeats; two testers
- **Expected:** Refuse activation, or enroll nobody
- **Actual:** Every contact created after activation was enrolled in both journeys and marked COMPLETED, including contacts made by other people with no consent recorded. Older contacts were not
- **Impact:** A half-built journey takes in every new contact. Hypothesis, not tested: with a message step it would contact people who never agreed
- **Owner:** Workflow engineering
- **Retest:** Activate a journey with no trigger: expect refusal, and no enrollment of new contacts

### CLAUDE-033 · Saved email templates reopen empty (high)

- **Seen by:** SUPER_ADMIN; rows L-79, T4-29; 3 repeats; two testers
- **Expected:** Body shown
- **Actual:** Name and subject shown, body and preview empty, although the server returns the body
- **Impact:** Templates cannot be maintained; a retype risks losing the approved text
- **Owner:** Web engineering
- **Retest:** Open, edit one word, save, reopen

### CLAUDE-035 · Hidden field values still reach the browser (high)

- **Seen by:** SALES_REP; rows L-83, T4-53, T4-58; 6 repeats; two testers
- **Expected:** Value left out entirely, as the settings page promises
- **Actual:** Screen hides it, but one background response still carries the real amount
- **Impact:** A field rule does not keep the value from the user; anyone who looks at page data can read it
- **Owner:** Platform and permissions
- **Retest:** Hide a field; no response to that role may contain its value

### CLAUDE-036 · A hidden phone number can be confirmed by searching for it (high)

- **Seen by:** ro; rows T4-52; 2 repeats; one tester
- **Expected:** A hidden field cannot be searched
- **Actual:** Searching the list by the hidden number returns the contact and a wrong number does not, so the value can be confirmed
- **Impact:** A role that may not see a field can still test and reconstruct its value
- **Owner:** CRM engineering
- **Retest:** Search by hidden phone as ro, expect 0 rows

### CLAUDE-038 · Field rules cannot be removed (high)

- **Seen by:** ADMIN; rows L-84, T4-49; 3 repeats; two testers
- **Expected:** Rule removed
- **Actual:** Message "[object Object]"; the rule stays
- **Impact:** Administrators cannot undo a restriction with Remove; workaround is to save the rule again as readable
- **Owner:** Platform and permissions
- **Retest:** Remove a rule, reload, expect it gone

### CLAUDE-039 · Tax, currency and access-rule changes are not audited (high)

- **Seen by:** SUPER_ADMIN; rows L-85, T4-65; 3 repeats; two testers
- **Expected:** Each change listed with actor
- **Actual:** Only users, roles, departments, levels, passwords and guided setup are listed. No currency, tax or field-rule change
- **Impact:** Nobody can prove who changed tax, currency or data access
- **Owner:** Platform and permissions
- **Retest:** Change a tax rate and a field rule; expect two audit entries with before and after

### CLAUDE-043 · Journeys accept unknown actions and report them as completed (high)

- **Seen by:** SUPER_ADMIN; rows T3-26; 2 repeats; one tester
- **Expected:** Save refused, or enrollment FAILED
- **Actual:** Save accepted on the live journey (200); enrollments show COMPLETED although nothing could run
- **Impact:** False success: automation reports completion having done nothing
- **Owner:** Workflow engineering
- **Retest:** Enroll into a journey with a bad key: save refused or status FAILED

## Medium and low findings

Full steps and evidence are in `matrix.csv`.

| ID | Severity | Finding | Observed | Repeats |
|---|---|---|---|---|
| CLAUDE-003 | medium | "No access" is reported as a service outage | "The billing service did not respond. Try again in a moment." | 4 |
| CLAUDE-004 | medium | People with the same name cannot be told apart | Tickets add a short code that the agent cannot find on their own account page; deal, lead, contact and task pickers show two identical names | 5 |
| CLAUDE-008 | medium | Error pop-ups on Deals after every handoff | Red "Request failed: You do not have read access to this record" on nearly every load | 5 |
| CLAUDE-012 | medium | A lead can be assigned to a read-only user | Accepted and stored; read-only user now owns it | 1 |
| CLAUDE-013 | medium | Double click creates two tasks or two tickets | Two records each time. Companies, contacts, calls and conversion made only one | 4 |
| CLAUDE-014 | medium | An ended session wipes the form and blames permissions | Toast says session expired, but the form and draft are wiped, no sign-in page; company page says "You need permission to create accounts." | 2 |
| CLAUDE-015 | medium | Managers and reps cannot save a Leads view | Refused: permission required; nothing saved | 2 |
| CLAUDE-016 | medium | Read-only users see all quotes while the deals are private | All quotes, amounts and pricing pages open; company and deal shown as raw codes | 2 |
| CLAUDE-017 | medium | New lead and Tasks stay in English in Arabic mode | Mirrored everywhere, no overflow. New lead (50 texts) and Tasks (14) stay English | 2 |
| CLAUDE-018 | medium | Language, time zone and currency settings do not save | Nothing is sent or saved, no message. Cairo is not in the time zone list | 2 |
| CLAUDE-019 | medium | Menus lead to 20 to 26 refused pages per role | 67 to 69 links per role; 20 to 26 are refused outright and another 10 to 19 open with refused parts. Wording ranges from clear to "service may be unavailable" | 1 |
| CLAUDE-027 | medium | The losing offer still looks open to the seller | Still "VIEWED", with no sign that another offer won | 3 |
| CLAUDE-034 | medium | Blank tax zone breaks the Tax settings page | Whole page replaced by "Something went wrong" | 3 |
| CLAUDE-037 | medium | Forecast category is lost when the stage changes in the same save | Category silently replaced by the stage default while the screen says "Deal updated". Category alone saves correctly | 5 |
| CLAUDE-040 | medium | Account tab reveals contacts the user cannot open | Tab lists 7 contacts with 6 emails; opening one is refused | 3 |
| CLAUDE-041 | medium | Contact totals count records the user cannot see | ro and cs1: tile 11 and "Page 1 of 1 - 11 total" with "No contacts found"; mkt: 11 total with 4 rows. repB shows 1 and 1 | 5 |
| CLAUDE-042 | medium | Segment and campaign lists reveal private contacts | Names and email addresses of the mkt-owned contacts are listed in both places | 2 |
| CLAUDE-044 | medium | Invoices show an internal code instead of the customer | "Account" shows a cut-off internal id; the order page and PDF show the name | 3 |
| CLAUDE-045 | medium | Duplicate or blank stage names fail silently | Server answers 409 / 422 but the screen shows no message and keeps the unsaved row, so it looks saved; other stage edits in the same save are applied | 2 |
| CLAUDE-046 | medium | Finance sees Export on invoices, orders and quotes but is refused | Button offered; all refused: toast "Export failed. Check your permissions" | 2 |
| CLAUDE-047 | medium | Invoice file lacks discount, credit and balance | Columns lack discount, credited and balance: INV-3 reads total 2250.50 paid 500 (implies 1750.50; screen 1500). INV-1 subtotal 3501 + tax 0 != total 3201. Accounts and orders are internal ids only | 2 |
| CLAUDE-048 | medium | Approval and evidence disappear from a won regulated deal | No approval notice, no evidence link or approver anywhere on the deal after win | 3 |
| CLAUDE-049 | medium | A made-up record can be enrolled in a journey | Accepted (201) on two journeys; enrollment shows COMPLETED. The field only takes a raw record id | 2 |
| CLAUDE-050 | medium | Invalid automation settings are saved without a warning | Saved (201) as {"_raw": "<typed text>"}; form closes with no warning | 2 |
| CLAUDE-051 | medium | Mentions in notes notify nobody | No picker in either place; note saved (201) as plain text; no notification to repB or cs1 | 2 |
| CLAUDE-052 | medium | Contracts accept an end date before the start date | Both accepted and saved (201). End date column also shows raw ISO format next to formatted start date | 2 |
| CLAUDE-053 | medium | Tickets show an internal code instead of the company | Account field shows the raw internal record id for both roles | 2 |
| CLAUDE-054 | medium | User search does not find people by name | 'Nora', 'Haddad', 'Nora Haddad', 'Rana', 'North', 'Ramy North' all return 'No users found.'; only email fragments ('repa2', 'cs1@…', 'example.test') match | 2 |
| CLAUDE-055 | medium | User page shows made-up data and live delete buttons | Name '?', Email '?', Joined '?', the same hard-coded phone '+1 555 000 111', roles admin/manager/ae/sdr that do not exist here, 'Tenant 1/Tenant 2', a made-up read/write/delete matrix, empty login history, live Save changes /… | 2 |
| CLAUDE-056 | medium | Custom fields are deleted with one click, no confirmation | One click on the trash icon sends DELETE (200) with no confirmation or warning | 2 |
| CLAUDE-057 | medium | Custom field values are not shown on the deal page | Deal page has no Custom Fields tab and no field on overview, list or More menu; the value is visible only inside the Edit form | 2 |
| CLAUDE-058 | medium | Shared option lists cannot be used on a field | The custom field form offers only typed options; no place to choose a set | 2 |
| CLAUDE-059 | medium | Translated labels are not applied | Saved (201) but the account Custom Fields tab still shows 'T4 Tier'; no place in the UI shows the translation | 2 |
| CLAUDE-060 | medium | Reordering module fields shows an error but works | Server answers 500 with an internal database-client error text and the UI says 'Could not reorder fields', yet the new order is saved | 2 |
| CLAUDE-061 | medium | Custom modules offer actions that sales roles are refused | Rep and manager see the module in the menu with 'New t4 asset', Archive, Edit, Delete and Configure; create and edit are refused 403 'Permission required: data:update' only after filling the form; Configure opens 'Restricted… | 2 |
| CLAUDE-062 | medium | Role table does not show real read access | SALES_REP and SALES_MANAGER show create/update but no 'read' for Accounts, Contacts, Deals, Leads, although both read them every day | 2 |
| CLAUDE-063 | medium | Field rules accept fields that do not exist | 201; rule listed as 'Cannot read' though it protects nothing (free-text field name) | 2 |
| CLAUDE-064 | medium | Audit entries do not say what changed or on which record | 'Changes' shows only an internal record id (no name, no before/after); searching 'T4' finds nothing | 2 |
| CLAUDE-065 | medium | Read-only users are offered actions that always fail | Offered and always refused: Follow, Log Call, Add Note, New activity, Add Task, New Lead, Import, Save current view, New dashboard. Only contact editing/upload is correctly withheld with a notice. | 2 |
| CLAUDE-005 | low | Reps see an Export button that always fails | Control is offered and always refused | 2 |
| CLAUDE-006 | low | No bulk owner change on the Deals list | Only Move stage and Delete are offered; bulk Reassign exists on Companies and Contacts | 2 |
| CLAUDE-007 | low | Report card rounds KWD to 2 decimals | Card shows KWD 1,000.13; table and file show 1,000.125 | 3 |
| CLAUDE-022 | low | Company column is empty in the sales report file | Company column empty on every row | 4 |
| CLAUDE-023 | low | Ticket history does not say who was assigned | "Assignment changed" without saying to whom | 2 |
| CLAUDE-024 | low | Import error rows do not match the file | Preview says rows 5 and 6; result says rows 4 and 5, then 2 and 3 on the repeat | 2 |
| CLAUDE-025 | low | New task has no owner field | Text says "with an owner" but there is no owner field; needs a second edit | 2 |
| CLAUDE-026 | low | Tickets page scrolls sideways on a phone | 11 of 12 fit; Tickets scrolls 29 px sideways; 7 unnamed buttons on Contacts | 1 |
| CLAUDE-066 | low | Buyer receipt lacks quote number, amount and seller | Only "Quote accepted", a separate reference code and date; no quote number, amount or seller | 3 |
| CLAUDE-067 | low | USD shown with one decimal on screen | Shown as $250.5, $751.5, $2,250.5 (PDF is correct) | 4 |
| CLAUDE-068 | low | Internal codes beside names in the forecast | Internal ids printed after every name | 3 |
| CLAUDE-069 | low | Segments do not say who was excluded or why | Segment shows only counts, no excluded list or reason. The "email consent" helper still selects a contact with no email (excluded later at campaign step as invalid address) | 2 |
| CLAUDE-070 | low | SLA accepts a resolution time shorter than the first response | Both accepted (201) and listed | 2 |
| CLAUDE-071 | low | Reps see workspace reminder switches that fail | Switches, Turn All Off, Enable All and Test are shown; toggle returns 403 and toast "Failed to update reminder HTTP 403"; value unchanged | 3 |
| CLAUDE-072 | low | Campaign and contact do not follow into the ticket | No create-ticket action on campaign member or contact; ticket has no campaign field; "Requester contact" empty although the email matches an existing contact (not visible to cs1) | 2 |
| CLAUDE-073 | low | Setup wizard returns at every new sign-in | Skip opens /dashboard and sends nothing to the server. Each fresh sign-in (new browser) lands on the full setup wizard again for adm; sa sees it too. In the same browser it is not forced again (cookie). | 2 |
| CLAUDE-074 | low | No way to open a user from the user list | No link from the list: clicking name or email does nothing; global search finds no users. The page exists only by typing /settings/users/<id> (or /admin/users/<id>). | 2 |
| CLAUDE-075 | low | Dropdown field can be created with no options | 201 both times; the field is created and the account form shows a dropdown with only 'Select…'. No edit control to add options later, only Remove. | 2 |
| CLAUDE-076 | low | A removed field name cannot be reused, with no reason given | 409 'Resource already exists' for 'T4 Empty' and 'T4 Required' although neither is listed any more; the UI shows only 'Failed to create field' | 2 |
| CLAUDE-077 | low | Option lists accept the same value twice | 'Red, Green, Red' and 'A, A' saved with the repeats (201) | 2 |
| CLAUDE-078 | low | Label translations accept invalid languages and fields | 'account.t4_nosuch' with locale '!!not a locale!!' saved (201) | 2 |
| CLAUDE-079 | low | Contact history shows "[object Object]" | Row shows 'changed customFields [object Object] -> [object Object]' | 2 |
| CLAUDE-080 | low | Reps can start a report they are not allowed to run | 'Run Report' is offered for Activities; clicking gives 'Permission required: analytics:export' (running a report asks for the export right) | 2 |
| CLAUDE-081 | low | Audit history cannot be exported | Setup Audit Trail has no export control; the only Export CSV is on the internal-operations page and is disabled with no records | 2 |
| CLAUDE-082 | low | Record creation is credited to "system" | Creation changes are attributed to 'system' although a signed-in user made them; later edits show the actor's email, not name | 2 |
| CLAUDE-083 | low | Setup checklist sends admins to a restricted page | Page says 'Restricted settings. Ask your workspace administrator for access.' to the ADMIN; SUPER_ADMIN opens Pipeline Settings. Refusal does not say Super Admin is needed. | 2 |

## Critical paths, each checked by two reviewers

| Path | First | Second | Result |
|---|---|---|---|
| Lead assignment, notification, linked task | Lead reviewer | Marketing and service | **FAIL**, both (CLAUDE-011) |
| Edit, approval, win on a regulated deal | Lead reviewer | Finance | **PASS**, both |
| Quote, buyer acceptance, one order, one invoice | Finance | Lead reviewer | **PASS**, both |
| Tax on the same path | Finance | Lead reviewer | **FAIL**, both (CLAUDE-020) |
| Payment entry | Finance | Lead reviewer | **FAIL**, both (CLAUDE-028) |
| Campaign to service handoff | Marketing and service | Lead reviewer (journeys only) | **FAIL** at the journey step (CLAUDE-031); account handoff to service passes |
| Hidden amounts | Lead reviewer | Administration | **FAIL**, both (CLAUDE-001, 035) |

## Role inventory

Every link in the menus and settings was opened once per role. Page, result, reason and visible actions are in `roleInventory.csv`.

| Role | Opens | Opens, parts refused or unavailable | Refused | Refused, worded as an outage |
|---|---|---|---|---|
| SUPER_ADMIN | 141 | 6 | 2 | 0 |
| ADMIN | 133 | 6 | 4 | 0 |
| SALES_MANAGER | 44 | 10 | 15 | 5 |
| SALES_REP | 40 | 12 | 17 | 5 |
| FINANCE | 38 | 11 | 18 | 5 |
| MARKETING | 28 | 20 | 19 | 5 |
| CUSTOMER_SUCCESS | 34 | 13 | 18 | 9 |
| READ_ONLY | 37 | 14 | 18 | 3 |

**Not defects:** single sign-on, API keys, chat, mail and payment pages need a provider or setup that this pilot does not have.

## Not tested, and why

| Check | Status | Reason |
|---|---|---|
| Tickets: Search and next page in assignee picker | UNTESTED | Controls do not appear with 4 eligible agents |
| Tickets: Record 101 and record 500 | UNTESTED | Not run: brief forbids creating hundreds of accounts here |
| Dashboards: Performance with volume | UNTESTED | Not run on shared staging, as instructed |
| Email timeline: Send and see on timeline | BLOCKED | Composer opens; no send attempted because real delivery is forbidden |
| Scale: 50, 250, 1000 seats; 10, 50, 200 workers | UNTESTED | Not run: load tests are forbidden on public staging |
| Lists: Pagination | UNTESTED | Not run: too few records, volume not seeded on staging |
| Price book: Create or use a price book | BLOCKED | No price book screen found; both addresses show Page not found |
| Delivery: Actual email delivery of the sent quote and invoice | BLOCKED | Not verified |
| Providers: Payment link and e-invoice clearance | UNTESTED | Not tested |
| Campaigns: Sender/provider prerequisite before Send | BLOCKED | Send becomes enabled with blank From email and no visible provider warning. What Send does without a provider was not exercised |
| Campaigns: Approval step / template picker | UNTESTED | No approval step and no template picker on campaign create/edit; DRAFT goes straight to Send/Schedule |
| Notifications: Customer ticket reply reaches bell | UNTESTED | Not reached: no inbound mail provider and no portal grant used |
| Support / Escalation: Escalation actually fires / manual escalate on a ticket | UNTESTED | Not reached: a firing rule is workspace-wide and would touch other reviewers' tickets; SLA breach needs hours. Ticket page has no manual Escalate action |
| Knowledge base / Support: Link article to ticket | UNTESTED | No such control on the ticket page (article page offers only Copy link / Use in email) |
| Customer portal: What a signed-in customer sees; disabled link refused | UNTESTED | Not reached: did not create a portal login or password |
| Renewals: Renewal action due list | BLOCKED | "No renewal actions due - Active contracts will appear on their notice date". Activation needs signature (Send for Signature not pressed) |
| Attribution: Attribution page | UNTESTED | Zero revenue and deals; T3 campaign listed. Real attribution needs a sent campaign and a click |
| Onboarding: Finish the wizard end to end | UNTESTED | Not run: finishing writes the shared workspace company profile and a permanent completed flag with no UI to undo it |
| Custom modules: Sales roles see all custom-module records, including an administrator's | UNTESTED | Rep and manager see every record in T4 Assets (no owner privacy as in core CRM). No setting found to control it; intended design unknown. |
| Field permissions: Export and global search with the phone hidden | BLOCKED | READ_ONLY export is refused 403 both before and after the rule, so the file could not be checked. Global search returns nothing for this contact by name or phone either way. |
| Hidden deal amount: Export of deals and a quote document for the deal | BLOCKED | Rep export always refused (known CLAUDE-005); no quote exists for T4 Deal (needs catalog lines), so no quote page or PDF to inspect |
| Templates / deal email: Pick 'T4 Template' in the deal's Compose email | UNTESTED | Composer inserts the raw tokens {{deal.name}} {{deal.amount}} into Subject and Message. Sending is prohibited, so merging at send time could not be checked. |
| Settings: API Keys, SSO, Slack/Teams, Operations pages | BLOCKED | No provider connected (not allowed to connect or create keys). API Keys shows 'Not Found' (token list 404), SSO config 404, Slack/Teams connection list 503, Operations reports 'erp' unavailable. Whether these are defects or missing prerequisites is not established. |
| Notifications settings: Change a notification preference, save, reload, downstream | UNTESTED | Not reached: only the page load was checked; time limit |
| Currencies: Currency edit and invalid rate | UNTESTED | Not reached: only the page load was checked; time limit, and a change would affect the shared workspace |
| Record numbering: Numbering rule valid/invalid | UNTESTED | Not reached: only the page load was checked; time limit |
| Assignment rules: Create a disabled 'T4' rule, invalid case, reload, second admin | UNTESTED | Not reached: only the page load was checked; time limit |
| Duplicate rules: Create/disable own rule, invalid case | UNTESTED | Not reached: only the page load was checked; time limit |
| Data quality: Run/read data quality results | UNTESTED | Not reached: only the page load was checked; time limit |
| Global search: Find own visible contact by name in Ctrl+K search | UNTESTED | 'No results' for 'T4 Phone' although the contact is listed for this user; cause (indexing delay or search defect) not investigated |
| Cleanup: Remove T4 custom fields, template and custom role after testing | UNTESTED | Deletion was blocked by the test tool's auto mode classifier; not retried. Items remain (listed in the report). |

**Acceptance cases to run once unblocked (not executed):**
1. Mail sandbox: send a quote; expect one message, a delivery state, and the message on the company timeline.
2. Mail sandbox: a customer replies to a ticket; expect the assignee to be notified.
3. A workspace with 501 agents: find and assign records 101 and 500; expect the choice to survive a reload.
4. Portal customer: sign in, see only own tickets and quotes; after access is disabled, expect a refusal.
5. Active contract inside its notice period; expect it in the renewal list and one task for the owner.

## Points for Codex to compare

No Codex test results were available, so these compare my results with the text of PR #434.

| PR #434 says | Observed |
|---|---|
| Field masking is maintained in reporting | Reports do mask amounts, but the deal page, board, list total and dashboard show $0 (CLAUDE-001). |
| Agents have distinguishable names | True on tickets only. The code shown is not visible on the agent's own account page, and other pickers show identical names (CLAUDE-004). |
| Guidance is shown for restricted links | True, but error pop-ups appear alongside it (CLAUDE-008). |
| Denied invoice states keep one main landmark | True. The message in that state is wrong (CLAUDE-003). |
| The 500th employee can be selected | Not checked here; the PR tested it with simulated data. |

## Facts and hypotheses

Rows in `matrix.csv` are observations unless marked otherwise. Two explanations were checked against both the screens and the source code: the country mismatch behind CLAUDE-020 and the two separate journey lists behind CLAUDE-031. One hypothesis remains: a trigger-less journey with a message step would contact people without consent (CLAUDE-032). It was not tested.

## Scale

No load test was run and no capacity claim is made. The plan for 50, 250 and 1,000 seats with 10, 50 and 200 workers is in `scaleTestPlan.md`.

## Left in the Claude-QA workspace

Fictional companies, deals, quotes, orders, invoices, tickets, draft campaigns, custom fields and modules; a 15% Saudi tax zone (the screen has no delete); one locked forecast submission; one published help article; three optional custom fields, one email template, one unused role and one custom module; field rules, including one that hides deal amounts from reps, which cannot be removed (CLAUDE-038). Quotes and invoices were addressed only to `example.test`, which cannot receive mail. No payment was taken, no provider was connected and no existing customer data was opened.
