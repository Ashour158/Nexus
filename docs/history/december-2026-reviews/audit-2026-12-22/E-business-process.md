# E. Business-process assessment

Found on build `f810dcda` and updated with retests on `07280b37`. Status per issue is in the [register](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/C-issue-register.xlsx).

## Lifecycle map

| Handoff | Starts it | From | To | Who | Expected | What happens | Missing or fails | Fix |
|---|---|---|---|---|---|---|---|---|
| Campaign to lead | Marketing adds a member | Campaigns | Leads | Marketing | Lead keeps its campaign | Consent checks work; the lead has no campaign link | Source, cost, return | MCS-013, MCS-012 |
| Lead to owner | Lead created | Leads | Assignment | System | Goes to the next eligible rep | Works on the new build, 4 of 4 | No reason shown when no rule matches | ADM-008 fixed; UXD-016 |
| First contact | Rep logs a call | Leads | Activities | SDR | Status moves, follow-up set | Call and follow-up save | Status stays New | FRT-011 |
| Lead to customer, contact and deal | Convert | Leads | Accounts, contacts, deals | SDR or rep | Reuse the existing company, carry history | Three records created in one step | Calls, notes and follow-up stay on the lead; duplicate company possible | FRT-004, FRT-006 |
| Deal to quote | New quote | Deals | Quotes | Rep | Product lines carry over | Lines are typed again | Deal product search finds nothing | FIN-013 |
| Quote pricing | Calculate | Price rules | Quote | System | List price, chosen discount, local tax | Sums are right | Hidden 5%, wrong tax, no currency conversion | FIN-001 to 004 |
| Quote to approval | Submit | Quotes | Approvals | Rep, manager | Goes to the rep's manager | Works when a rule exists | A cancelled request leaves the quote stuck | DEA-006, FRT-007 |
| Approval to customer | Prepare and send | Quotes | Customer page | Rep | Branded document sent | Link and PDF work; email delivery not verified | Raw ids and "Nexus CRM" as seller on the PDF | FIN-010, DEA-017 |
| Renegotiation | Customer asks for change | Quotes | Quotes | Rep | New revision replaces the old | Only Duplicate exists | No revision; both offers can be accepted | DEA-005, DEA-001 |
| Acceptance to won deal and order | Customer accepts | Customer page | Deals, orders | System | Deal won, order created | Optional setting, off by default | Won amount stays at the old value | DEA-010, FIN-029 |
| Order to invoice | Button | Orders | Invoices | Finance | Bill what was delivered, with a due date | Full amount, no duplicate | No due date, no part billing | FIN-005, FIN-016 |
| Invoice to cash | Record receipt | Invoices | Payments | Finance | Balance and overdue list | Balances right | No aging or refunds; credited invoice says Paid | FIN-017, FIN-018 |
| Won deal to commission | Win | Deals | Commission | System | Statement created | 5% of 7,500 = 375, right (a separate deal) | The report shows no rows | FIN-028 |
| Customer to service | Ticket | Accounts | Tickets | Support | Agent sees the customer | Tickets work; late replies now recorded | Little customer context; unassigned breach alert not retested | MCS-017, MCS-004 |
| Service to health | Breach | Tickets | Accounts | System | Health drops, owner told | Health stays at 70 | No link | MCS-005 |
| Customer to renewal | Contract end | Contracts | Deals | Customer success | Renewal deal created | Customer success is refused | No route or reminder | MCS-006 |
| Leaver | Admin transfers | Users | New owner | Admin | Everything moves, access ends | 18 records moved; access now ends | Quotes, approvals, tickets and contracts not tested | ADM-001 fixed |

## Stress scenarios

| # | Scenario | Result |
|---:|---|---|
| 1 | Complete enterprise sale | **Partial.** Tested in linked parts by different testers, not as one unbroken run. Breaks at campaign link, lead history and renewal |
| 2 | Lost opportunity | **Partial.** Impossible in the main workspace. Works in a new workspace. Effect on tasks and reports not completed |
| 3 | Quote renegotiation | **Fail.** No revisions, and an older offer can still be accepted |
| 4 | Employee departure | **Partial.** Customers, leads, deals and tasks move, and the account is disabled. Approvals and quotes not tested |
| 5 | Duplicate customer | **Fail.** Duplicates created without warning; merge leaves finance and ticket records behind |
| 6 | Several currencies | **Fail.** EGP and SAR products are priced one for one. The exact case, an EGP customer with a USD pipeline, was not completed |
| 7 | CEO's 12 questions | **Fail.** 3 answered, 1 partly, 1 wrong, 2 unusable, 5 refused by role |
| 8 | New employee's first day | **Partial.** Lead, call, callback, conversion and quote done. Approval request failed; no guidance |
| 9 | Settings change during business | **Partial.** Stage rename and probability work. A new required field froze every existing lead |
| 10 | Several people at once | **Partial.** Deals refuse stale saves. Customers and contacts lose data. Three of the five cases were not tested |

## One-deal test

One deal was created, renamed, moved through three stages, re-dated, noted, called, re-priced, won and refreshed. The built-in money pages were right at every step. Custom dashboards were not: one deal counted as 2 after creation and more after each edit (BIX-001). On the new build, new widgets count it once.

## Renaming test

Deals were renamed Projects, Accounts became Customers and Contacts became Stakeholders. The new release uses the names on more pages, but not on every screen, message or export (ADM-015).

## Does it deliver the business outcome?

Click and time figures come from scripts, not people. A person will be slower.

| Capability | Expected outcome | Delivered? | Measured |
|---|---|---|---|
| Lead management | Better conversion | Partly | Create lead: 8 clicks, 7.6 s |
| Assignment | Faster response | Yes on the new build | 4 of 4 leads assigned |
| Deals | Better pipeline control | Partly | Create deal: 12 clicks, 10.2 s |
| Activities | Fewer missed follow-ups | Partly | Log call: 8 clicks. History lost on conversion |
| CPQ | Faster, accurate proposals | Fast, not accurate | One-line quote: about 11 to 13 clicks, 19 to 26 s |
| Approvals | Less margin leakage | Partly | Approvals work, but 5% is given away before anyone approves |
| Forecast | Predictable revenue | Mostly | Pipeline matched raw records |
| Reporting | Better decisions | No | 33 of 77 checks failed on the first build |
| Automation | Less manual work | Partly | Automation rules 3 of 3; wizard 0 of 3; escalations 0 of 7 |
| Support | Better response | Partly | Late reply now recorded |
| Data governance | Trustworthy records | No | 2 of 2 stale customer saves lost data |
| AI | Better priorities | No | Three serious deal risks missed |

**Estimate:** at list price, the hidden discount costs 5% of quoted value, or $50 on $1,000. A US customer wrongly charged 10% pays $95 extra on a $950 net quote.

## Feature classification

| Class | Features |
|---|---|
| Fully operational in the cases tested | Deal editing, call logging, payments, document numbers, commission calculation, manager approvals, ownership transfer, consent checks, ticket status rules, validation rules, import history |
| Partially operational | Quotes, invoices, credit control, contracts, forecast, report builder, dashboards, segments, custom fields, roles, search |
| Disconnected | Segments and campaigns, tickets and account health, recycle bin, mapping templates, booking page, system settings, label translations |
| Superficial | Account health, competitors, kits, vendors, user detail page |
| Simulated | System status and feature-flag sample data (first build) |
| Configuration dependent | Order on acceptance, credit approval, issuer details, calendar, sales report data source |
| Broken | Tax by country, currency pricing, merge, lead document upload, public deal rooms, Workflow Rules wizard, escalation, deal approvals, sales reports |
| Missing | Quote revisions, exchange-rate screen, aging, refunds, renewals for customer success, setup audit |
| Unverified | E-signature, cadences, journeys, custom modules, sandbox, Blueprint, real email delivery |
