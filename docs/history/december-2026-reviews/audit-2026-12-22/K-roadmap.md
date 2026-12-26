# K. Implementation roadmap

Built from the issue register, so every open P0 and P1 appears exactly once. Status is for build `07280b37`. Complexity is an estimate by AI reviewers: S small, M medium, L large. No calendar estimate is given because team size is unknown.

## Phase 0: stop wrong money and lost data

- **Objective:** No wrong figure, silent overwrite or lost record on the core path.
- **Depends on:** None. Start here.
- **Disciplines:** Finance backend, CRM backend, data engineering, database, QA
- **Modules:** Accounts, Analytics, Dashboards, Documents, Global search, Pipeline, Quote pricing, Quotes, Tax settings
- **Size:** 14 open items (1 S, 11 M, 2 L)
- **Business impact:** Without this, every quote, merge and pipeline total can be wrong.
- **Exit conditions:** Every item passes its acceptance test on the pilot. The 10 x 1,000 test also passes with a tax rate other than 10%, and with no tax rate. Existing quotes and merged accounts are checked for damage.

| Issue | Severity | Status | Change required | Module | Size | Accepted when | Test |
|---|---|---|---|---|---|---|---|
| BIX-001 | P0 | Partly fixed | Make current state per record the default for every dataset; offer event history as a separate, clearly named dataset | Dashboards / Report builder | L | After the same steps every Sum shows 25,000 and Count shows 1; a won-deals report by record is possible | Browser test of the steps, asserting the acceptance line |
| BIX-002 | P0 | Partly fixed | Ship a Lost stage in the default pipeline, add a stage type to the editor, and add a Mark lost action with a required reason | Pipeline | M | Marking a deal lost removes it from open pipeline and changes win rate and lost reasons after reload | Browser test of the steps, asserting the acceptance line |
| DAT-001 | P0 | Still present | Block merge until finance and ticket re-parenting is reliable and reconciled | Accounts / Merge | L | Every related record, including finance and support, moves to the surviving account | Automated UI/API test: Account merge orphans quotes, invoices, contracts and tickets |
| DAT-002 | P0 | Still present | Reuse the deal version check; send only changed fields | Accounts, Contacts | M | Two gets a conflict warning, or only changed fields are written | Automated UI/API test: Account and contact edits silently overwrite a colleague's change |
| DAT-003 | P0 | Still present | Send and verify content; reject metadata-only uploads; add download | Documents | M | File bytes stored and downloadable with the same checksum | Automated UI/API test: Lead and deal document upload stores the file name but not the file |
| FIN-001 | P0 | Still present | Remove the fallback. Block issue when tax cannot be determined, or apply an explicit zero-rate reason | Quote pricing / tax | S | No configured rate means no tax, or a block asking for tax setup | Automated check: Repeat for FIN US Clinic, a country with no tax zone, and take it through to an issued invoice -> No configured rate means no tax, or a block asking for tax setup |
| FIN-002 | P0 | Still present | Resolve jurisdiction from the billing or shipping country and show the matched rate on the quote | Tax settings / CPQ | M | 5% of $950 = $47.50 | Automated check: Read the tax line -> 5% of $950 = $47.50 |
| FIN-003 | P0 | Still present | Convert with a dated rate or refuse the line; show source currency and rate | Quote pricing / currency | M | Converted at a dated rate, or blocked as an incompatible currency | Automated check: Run CPQ, create, send, accept and convert -> Converted at a dated rate, or blocked as an incompatible currency |
| FIN-004 | P0 | Still present | Make automatic discounts opt-in, editable, and named on the quote | Quote pricing | M | No discount unless requested or set by a visible rule | Automated check: Repeat with PREPAID terms -> No discount unless requested or set by a visible rule |
| UXD-001 | P0 | Still present | Convert or exclude by currency in the read model and show the exclusion count | Analytics | M | KWD converted at the stated rate, or excluded and labelled as /forecast does | Browser test covering the steps above |
| DAT-021 | P1 | Still present | Preserve non-empty values; log the merge | Accounts / Merge | M | Fill blanks or show conflicts | Automated UI/API test: Merge discards the losing record's values without warning |
| DEA-001 | P1 | Not retested | Mark quotes as alternatives by default, close siblings on acceptance, warn on a second order, allow an explicit 'additional quote' option | Quotes / Portal / Orders | M | After one of two alternative quotes is accepted, the other link refuses and a second order needs explicit confirmation | Automate: After one of two alternative quotes is accepted, the other link refuses and a second order needs explicit confirmation |
| FRT-001 | P1 | Still present | Apply the same record scope to search results as to list pages | Global search | M | Mona searching "Riyadh Specialist" gets no results | Automate: Mona searching "Riyadh Specialist" gets no results |
| UXD-002 | P1 | Still present | Apply the caller's record scope in the analytics service, or gate the page to managers | Analytics / Permissions | M | Same record scope as /deals, /analytics and /reports | Browser test covering the steps above |

**Also in this phase (operations):** Codex reported 191 failed messages in the outbox relay on the pilot, 170 of them forecast updates. Review them by workspace before replaying any. We did not check this ourselves, and our test workspaces may have added to it.

**Already fixed, keep a regression test:** ADM-001, DEA-002, MCS-001

## Phase 1: a dependable quote-to-cash and pipeline

- **Objective:** A rep, manager and finance user can complete one sale and agree on its numbers.
- **Depends on:** Phase 0
- **Disciplines:** Finance backend, CRM backend, frontend, reporting, QA
- **Modules:** Accounts, Analytics, Approval processes, Approvals, CPQ, Contracts, Currency precision, Currency settings, Dashboards, Deals, Import, Invoices, Lead conversion, Orders, Pipelines, Quotes, Report builder, Roles, Sales reports, Session, Settings
- **Size:** 32 open items (17 S, 14 M, 1 L)
- **Business impact:** Makes a supervised paying pilot possible.
- **Exit conditions:** One sale runs from lead to paid invoice through the screens with no workaround. Dashboard, forecast, reports and invoice register agree.

| Issue | Severity | Status | Change required | Module | Size | Accepted when | Test |
|---|---|---|---|---|---|---|---|
| ADM-033 | P1 | Still present | Add Won and Lost stage types and create both by default in every pipeline | Pipelines | S | An administrator can mark a stage as won or lost, and a deal reaching it is closed | Automated check: Try to set Status to Won in Edit -> An administrator can mark a stage as won or lost, and a deal reaching it is closed |
| ADM-038 | P1 | Still present | Apply processes to deal stage changes, or offer only modules that are enforced | Approval processes | M | The deal waits for approval and cannot be won until the manager decides | Automated check: Move each to Closed Won and check the manager's approval inbox -> The deal waits for approval and cannot be won until the manager decides |
| BIX-003 | P1 | Still present | Use one field name; show who can see each dashboard | Dashboards | S | A dashboard ticked as shared is visible to a colleague after reload | Browser test of the steps, asserting the acceptance line |
| BIX-004 | P1 | Partly fixed | Exclude and count unrated records, name the currency, and link to a rate screen | Report builder / Dashboards | M | With one unrated deal, reports show rated totals plus "1 deal excluded: KWD" | Browser test of the steps, asserting the acceptance line |
| DAT-004 | P1 | Still present | Normalise the update response; test edit-save-render | Accounts | S | Success message and updated page | Automated UI/API test: Account page crashes after every successful save |
| DAT-015 | P1 | Still present | Validate against enabled currencies | Import / Deals | S | Row rejected | Automated UI/API test: Import accepts currency "ZZZ" and shows it in pipeline totals |
| DAT-019 | P1 | Still present | Send null for cleared fields | Accounts | S | Phone is blank | Automated UI/API test: Cleared account fields are not saved |
| DEA-003 | P1 | Not retested | Keep the policy version the quote was priced under, or offer one-click Reprice; warn approvers and admins | Quotes / Approvals | M | After a tier is added, an open quote can be repriced and submitted from its own page | Automate: After a tier is added, an open quote can be repriced and submitted from its own page |
| DEA-004 | P1 | Still present | Fix both reads and add an end-to-end create/list/remove test | Settings / CPQ | S | A tier and a rule added in the UI are listed after reload and can be removed | Automate: A tier and a rule added in the UI are listed after reload and can be removed |
| DEA-005 | P1 | Still present | Add 'Revise' that copies lines into an editable new revision, supersedes the old one and shows a price comparison | Quotes | L | A rejected quote can be revised, resubmitted and accepted under one quote number, and the old link refuses | Automate: A rejected quote can be revised, resubmitted and accepted under one quote number, and the old link refuses |
| DEA-006 | P1 | Still present | Return the quote to DRAFT when its request is cancelled | Approvals / Quotes | S | After cancelling, the quote is DRAFT and can be resubmitted | Automate: After cancelling, the quote is DRAFT and can be resubmitted |
| DEA-007 | P1 | Not reproduced | Resolve approvers from policy, or hide the form until it is configured and say why | Quotes / DRQ | M | A rep can submit a DRQ and the manager receives it | Automate: A rep can submit a DRQ and the manager receives it |
| DEA-008 | P1 | Not reproduced | Validate that the chosen role has at least one active user when saving a rule; show the missing role on the quote | CPQ / Approvals | M | Saving a rule with an unstaffed role warns the admin, and a staffed one routes the quote | Automate: Saving a rule with an unstaffed role warns the admin, and a staffed one routes the quote |
| DEA-010 | P1 | Not retested | Update deal amount from the accepted quote, or prompt when they differ | Deals / Quotes | S | Accepting an 8,360 quote on a 20,000 deal leaves a won amount of 8,360 or a visible warning | Automate: Accepting an 8,360 quote on a 20,000 deal leaves a won amount of 8,360 or a visible warning |
| DEA-012 | P1 | Not retested | Send role steps to every holder with any-one approval, or prefer the requester's line | Approvals | M | A SALES_MANAGER role step for the Gulf AE can be decided by the Gulf manager | Automate: A SALES_MANAGER role step for the Gulf AE can be decided by the Gulf manager |
| FIN-005 | P1 | Not retested | Derive the due date from terms and allow editing in draft | Invoices | S | Due 30 days after issue | Automated check: Read Due date in the app and on the PDF -> Due 30 days after issue |
| FIN-006 | P1 | Still present | Give Finance read access to billed accounts by default | Roles / contracts | S | Finance can find the customers it bills | Automated check: Search the Account field on /contracts -> Finance can find the customers it bills |
| FIN-007 | P1 | Still present | Configure the read model and never show an error as an empty result | Sales reports | S | Deal data, or a clear "report unavailable" message | Automated check: Choose each report and 12 months -> Deal data, or a clear "report unavailable" message |
| FIN-008 | P1 | Still present | Make the invoice dataset available and reconcile it with the invoice register | Report builder | M | Billed totals by month | Automated check: Run Report -> Billed totals by month |
| FIN-009 | P1 | Still present | Add a dated exchange-rate screen with audit history | Currency settings | M | Admin can enter dated rates | Automated check: Look for a rate field -> Admin can enter dated rates |
| FIN-010 | P1 | Still present | Resolve names on the server and use the seller company as the issuer | Orders / invoices / PDF | S | Customer, deal, quote and product names | Automated check: Open its order and invoice -> Customer, deal, quote and product names |
| FIN-011 | P1 | Still present | Support ISO minor units or hide unsupported currencies | Currency precision | M | KWD 1,000.125 kept and quotable | Automated check: Create a quote -> KWD 1,000.125 kept and quotable |
| FIN-013 | P1 | Still present | Fix the search and carry lines to the quote | Deals / products | S | Catalogue product added to the deal | Automated check: Search RECON-1000 -> Catalogue product added to the deal |
| FIN-014 | P1 | Not retested | Separate internal approval from customer signature | Contracts | M | Customer signature or separate approval before ACTIVE | Automated check: Click Sign as its creator -> Customer signature or separate approval before ACTIVE |
| FRT-004 | P1 | Still present | Show or relink lead activities, notes and open tasks on the converted records | Lead conversion | M | After conversion the call, note and task appear on the deal and contact | Automate: After conversion the call, note and task appear on the deal and contact |
| FRT-006 | P1 | Still present | Preselect an exact match and warn, without revealing details, when another rep owns the company | Lead conversion | M | Exact name match needs an explicit choice before a new company is created | Automate: Exact name match needs an explicit choice before a new company is created |
| FRT-007 | P1 | Not retested | Ship a default rule that sends requests to the rep's manager, and say "Ask your administrator" instead of "Retry" | Quotes / approvals | M | In a new workspace a 25% discount reaches the rep's manager without setup | Automate: In a new workspace a 25% discount reaches the rep's manager without setup |
| LEAD-001 | P1 | Still present | Default to the workspace base currency, remember the user's choice, show a notice with deals in other currencies, and offer a converted total with rate and date | Dashboards | S | With base USD and deals in USD and KWD, the dashboard opens in USD, shows 60 active deals and states that 1 KWD deal is excluded or converted | Seed 60 USD deals and 1 KWD deal; assert default currency, count, and that the choice survives reload |
| UXD-005 | P1 | Still present | Allow the same-origin redirect in the hydration gate, or refresh before that call | Session | S | Silent refresh, page opens | Delete nexus_token, open 5 tabs, expect 0 error screens |
| UXD-008 | P1 | Still present | Fix the feed or hide both pages; reuse the real pipeline stages | Analytics | M | Same deals as /reports (55 to 58+) | Browser test covering the steps above |
| UXD-009 | P1 | Still present | Rename to "Customer annual revenue", total over the full filter, and respect currency | Accounts | S | ARR means recurring revenue billed to customers | Browser test covering the steps above |

**P2, P3 and enhancements**

| Issue | Severity | Status | Change required | Size |
|---|---|---|---|---|
| FRT-009 | P2 | Still present | Align the page with the API and guard missing data | S |

## Phase 2: access, administration and clean data

- **Objective:** An administrator can govern users, access, imports and duplicates without help.
- **Depends on:** Phase 0. ADM-004 should follow UXD-002 and FRT-001, because they need one shared access rule.
- **Disciplines:** Identity, platform backend, data engineering, frontend, security review, QA
- **Modules:** Accounts, Audit, Bulk actions, Custom fields, Data sharing, Deals, Documents, Export, Field permissions, GDPR, Global search, Import, Invitations, Notifications, Permissions, Recycle bin, Setup, User detail, Users
- **Size:** 59 open items (18 S, 36 M, 5 L)
- **Business impact:** Lets a customer run Nexus without the vendor on call.
- **Exit conditions:** Join, move and leave tests pass. Every setup change is in the audit trail. Export, edit and re-import returns the same data.

| Issue | Severity | Status | Change required | Module | Size | Accepted when | Test |
|---|---|---|---|---|---|---|---|
| ADM-002 | P1 | Partly fixed | Connect the button to the working deactivation action | User detail | S | The user is suspended, or the screen shows an error | Automated check: Reload the users list and sign in as that user -> The user is suspended, or the screen shows an error |
| ADM-003 | P1 | Still present | Load saved values and send only changed fields | User detail / org structure | S | The saved manager is shown and is kept when another field changes | Automated check: Change only the job title, press Save org assignment and open the org chart -> The saved manager is shown and is kept when another field changes |
| ADM-004 | P1 | Still present | Apply sharing in lists, search and edits as well as single records | Data sharing | L | Shared records appear in lists and search and allow the granted access | Automated check: As the rep, look for it in the list and search, then edit it -> Shared records appear in lists and search and allow the granted access |
| ADM-005 | P1 | Still present | Check only fields being changed, and show missing fields on the lead page | Custom fields / leads | M | Old leads stay workable and the user is asked for the missing value | Automated check: Open the old lead and try to assign, change status or convert -> Old leads stay workable and the user is asked for the missing value |
| ADM-006 | P1 | Still present | Offer custom fields in mapping and run the same checks in preview | Import | L | The column can be mapped, and preview warns about missing values | Automated check: Run the import -> The column can be mapped, and preview warns about missing values |
| ADM-007 | P1 | Still present | Check a permission instead of a role name | Bulk actions | S | Both roles can reassign records in their scope | Automated check: Repeat on contacts -> Both roles can reassign records in their scope |
| ADM-010 | P1 | Still present | End all sessions on reset | Users | S | All existing sessions end at once | Automated check: Use the open session to load deals -> All existing sessions end at once |
| ADM-011 | P1 | Still present | Record and show every setup change with old and new values | Audit | L | Each change shows who, when, old value and new value | Automated check: Open Setup Audit Trail -> Each change shows who, when, old value and new value |
| ADM-012 | P1 | Still present | Filter history and activities with the same rule, and show 'Hidden' instead of $0 | Field permissions | M | The amount is hidden everywhere for that role | Automated check: As the rep, open the deal and its Journey timeline -> The amount is hidden everywhere for that role |
| ADM-013 | P1 | Still present | List pending invitations with copy link, resend and cancel | Invitations | M | The pending invitation is visible with a way to complete it | Automated check: Look for resend, cancel or copy link -> The pending invitation is visible with a way to complete it |
| ADM-043 | P1 | Still present | Process requests with a visible status, due date and completion record, and keep one erasure page | GDPR | M | The request is completed or assigned to someone, and the person's data is removed or masked | Automated check: Check the request and open the contact -> The request is completed or assigned to someone, and the person's data is removed or masked |
| DAT-005 | P1 | Still present | Validate users against the auth source | Accounts / Bulk | M | Ownership changes | Automated UI/API test: Bulk reassign fails for every user tried |
| DAT-006 | P1 | Partly fixed | Point the page at one authoritative bin | Recycle bin | M | Removed records listed and restorable | Automated UI/API test: Recycle Bin is empty although records were removed |
| DAT-007 | P1 | Still present | Repair filing. It fails safely, which is good | Deals | M | Deal moves to recycle bin | Automated UI/API test: Deals cannot be deleted |
| DAT-008 | P1 | Still present | Send {} as the contact scan does | Accounts / Duplicates | S | Scan starts | Automated UI/API test: Account duplicate scan never runs from either screen |
| DAT-009 | P1 | Still present | Check name, VAT/tax ID, email, phone, domain | Accounts | M | Warning before save | Automated UI/API test: Account creation gives no duplicate warning, even for the same name, email or VAT |
| DAT-010 | P1 | Not retested | Expose full field sets, custom fields and owner mapping | Import | L | Core customer fields can be mapped | Automated UI/API test: Account import accepts only name, website, industry, phone and external ID |
| DAT-011 | P1 | Not retested | Export all permitted fields with labels; match on Nexus id | Export | M | Complete export; re-import matches by id | Automated UI/API test: Exports omit most fields and cannot be used to update records |
| DAT-012 | P1 | Not retested | Fix version comparison; add rollback of created rows | Import | M | Previous values restored | Automated UI/API test: Undo of import updates does not restore values |
| DAT-014 | P1 | Partly fixed | Ask for a record or allow library files; honest progress | Documents | M | File stored, listed, downloadable | Automated UI/API test: Document Library and account document upload both fail |
| DAT-020 | P1 | Still present | Add lookups to the form | Accounts | M | Editable, with lookup | Automated UI/API test: Parent account and owner, type, status, tier cannot be edited |
| FRT-002 | P1 | Still present | Decrypt or omit names in jobs and API responses, and link to the lead | Notifications | S | Reminder shows the readable name and opens that lead | Automate: Reminder shows the readable name and opens that lead |
| LEAD-002 | P1 | Partly fixed | Fix the module payload, make template steps repeatable, and undo or resume after a failure | Setup | M | Each template finishes in a new workspace, and applying it twice creates no duplicates or errors | Apply all three templates in fresh workspaces, twice each |
| UXD-004 | P1 | Still present | Index contacts (name, email, normalised phone), quotes and products | Global search | M | Contact Nour Farouk is returned | Browser test covering the steps above |
| UXD-010 | P1 | Partly fixed | One shared access-denied state for 403; hide links the role cannot use | Permissions / error states | M | "You don't have access to this page", as Tickets and Approvals already show | Browser test covering the steps above |

**P2, P3 and enhancements**

| Issue | Severity | Status | Change required | Size |
|---|---|---|---|---|
| ADM-015 | P2 | Partly fixed | Use the saved names in every screen, message and export | L |
| ADM-016 | P2 | Still present | Show custom fields on the overview | M |
| ADM-017 | P2 | Still present | Allow safe edits and connect global lists | M |
| ADM-018 | P2 | Not retested | Replace JSON with form fields and check rules when saving | M |
| ADM-019 | P2 | Still present | Link the task to the triggering record | S |
| ADM-020 | P2 | Still present | Keep one builder and hide the others | M |
| ADM-021 | P2 | Still present | Add required recipients | S |
| ADM-022 | P2 | Not retested | Connect or hide each setting and keep one base currency | M |
| ADM-023 | P2 | Still present | Use a picker and add fiscal year start | S |
| ADM-024 | P2 | Still present | Merge the two pages | M |
| ADM-025 | P2 | Not retested | Use pickers, confirm write access and correct the text | M |
| ADM-026 | P2 | Not retested | Use a field picker and return a clear message | S |
| ADM-027 | P2 | Not retested | Offer to move or share related records | M |
| ADM-028 | P2 | Not retested | Export names beside ids and include custom fields | M |
| ADM-030 | P2 | Still present | Use the same permission message everywhere | S |
| ADM-034 | P2 | Still present | Send deletes without that header, show errors, and ask where open deals should go | S |
| ADM-035 | P2 | Still present | Show the server's message | S |
| ADM-037 | P2 | Still present | Score the full lead record and show one score with its reasons | M |
| ADM-039 | P2 | Still present | Read and write the same data the settings pages use, and warn about anything left out | M |
| ADM-040 | P2 | Still present | Apply codes to every listed module or remove the unsupported ones | M |
| ADM-041 | P2 | Still present | Use a list of modules, keep run history and offer the file | S |
| ADM-042 | P2 | Still present | Start from the standard layout, add draft and publish, show names and include custom fields | M |
| ADM-044 | P2 | Still present | Use the translations in menus, lists and forms, with one name per language | M |
| DAT-016 | P2 | Not retested | Use one validator for both | M |
| DAT-017 | P2 | Not retested | Honour or refuse the mapping | S |
| DAT-018 | P2 | Not retested | Use currency digits; add format options | M |
| DAT-022 | P2 | Not retested | Compare on normalised hashes | M |
| DAT-023 | P2 | Not retested | Support it or reject unsupported fields | M |
| DAT-024 | P2 | Not retested | Server-side aggregates and filtered export | M |
| DAT-025 | P2 | Not retested | Connect or hide | S |
| DAT-026 | P2 | Not retested | Show the link in profile | M |
| DAT-027 | P2 | Not retested | Match across first and last name | S |
| DAT-028 | P2 | Not retested | Add invoices, value, next activity, address and phone lists | M |
| LEAD-003 | P2 | Still present | List every file linked to the account on its Documents tab | S |

**Already fixed, keep a regression test:** FRT-005, ADM-029

## Phase 3: automation, service, marketing and reporting depth

- **Objective:** Rules that can be saved actually run, and service data reaches sales.
- **Depends on:** Phase 1 and 2 (ownership, audit, approvals)
- **Disciplines:** Workflow backend, marketing and service teams, reporting, QA
- **Modules:** Accounts, Calendar, Customer success, Deal rooms, Escalation rules, Modules, Segments, Tasks, Tickets, Workflow Rules
- **Size:** 65 open items (28 S, 34 M, 3 L)
- **Business impact:** Reduces manual follow-up. This is where buyers compare Nexus with Zoho and HubSpot.
- **Exit conditions:** Each saved rule shows its last run and result. A breached ticket and a due renewal reach the account owner.

| Issue | Severity | Status | Change required | Module | Size | Accepted when | Test |
|---|---|---|---|---|---|---|---|
| ADM-009 | P1 | Still present | Make the wizard use the working automation engine, or hide it | Workflow Rules | L | Three runs and three tasks | Automated check: Create 3 leads and open run history -> Three runs and three tasks |
| ADM-014 | P1 | Partly fixed | State the plan limit up front, and enable modules for the pilot if they are part of the offer | Modules | M | Modules are created, or the plan limit is explained before starting | Automated check: Read the message -> Modules are created, or the plan limit is explained before starting |
| ADM-036 | P1 | Still present | Start escalations from record events, and show running escalations on the page | Escalation rules | M | The manager is notified one minute after each lead becomes overdue | Automated check: Check the manager's notifications -> The manager is notified one minute after each lead becomes overdue |
| DAT-013 | P1 | Still present | Fix public endpoint; distinguish error from expired | Deal rooms | M | Buyer sees the room | Automated UI/API test: Published deal room link shows "Deal Room Not Found" |
| FRT-003 | P1 | Still present | Save meetings in the CRM first, sync to Google only when connected, and show CRM activities in the calendar | Calendar | M | A rep with no Google link saves a meeting and sees it after reload | Automate: A rep with no Google link saves a meeting and sees it after reload |
| FRT-008 | P1 | Still present | Let the server verify the owner with its own rights, or hide the picker | Tasks | S | Rep assigns to an active teammate and it persists, or no picker is shown | Automate: Rep assigns to an active teammate and it persists, or no picker is shown |
| MCS-004 | P1 | Not retested | Notify assignee on assignment; route unassigned breaches to queue owner and manager; add escalate with reason | Tickets / escalation | M | Both events create an in-app notice for the right person | Breach with null assignee notifies the manager |
| MCS-005 | P1 | Still present | Show "Not enough data"; add tickets, breaches, CSAT and renewal date; list contributing factors | Accounts | M | New account shows no score; a breached ticket lowers it with a visible reason | Health with no inputs returns unavailable |
| MCS-006 | P1 | Still present | Add "Request renewal" from account and ticket, and read-only contract dates for CS | Customer success / renewals | M | CS action creates an owned renewal linked to account and contract | CS renewal request flow |
| MCS-007 | P1 | Still present | Field picker, lead module, eligibility counts, "Use segment" in campaigns | Segments / campaigns | L | One saved segment shows total, eligible and suppressed, and can fill a campaign | Segment with consent filter used by campaign |

**Also in this phase:** the 15 extra Codex items are listed in the register. Codex reports evidence of a fix for most of them. Confirm M27 (preview against final total), M11 (who may see margin) and M04 (live delivery counts).

**P2, P3 and enhancements**

| Issue | Severity | Status | Change required | Size |
|---|---|---|---|---|
| BIX-005 | P2 | Not retested | Fix the query and return a specific message | S |
| BIX-006 | P2 | Not retested | Offer joined fields in dimensions, measures and filters | M |
| BIX-007 | P2 | Not retested | Score missing contact, activity, margin and open urgent tickets; say "not enough data" for new deals | M |
| BIX-008 | P2 | Not retested | Return null when the sample is insufficient | S |
| BIX-009 | P2 | Not retested | Show the real field or a dash | S |
| BIX-010 | P2 | Not retested | Show "no comparison" when the base is zero | S |
| BIX-011 | P2 | Not retested | Fix or define the figure | M |
| BIX-012 | P2 | Not retested | Say in the form what the number covers; show leader call and team sum separately | M |
| BIX-013 | P2 | Not retested | Add quota and territory permissions to the sales leader role | M |
| BIX-014 | P2 | Not retested | Add an Executive role with read access to finance, team results and tickets | M |
| BIX-015 | P2 | Not retested | Add links, cost, trigger and a duplicate warning | M |
| BIX-016 | P2 | Not retested | Offer closing requirements by stage | M |
| DEA-013 | P2 | Not retested | Offer roles in a list, validate on save, and name the missing approver | S |
| DEA-014 | P2 | Not retested | Warn on unresolved approvals and unaccepted quotes when closing | M |
| DEA-015 | P2 | Not retested | Show margin per line and flag lines below the floor by default | M |
| DEA-017 | P2 | Not retested | Use the workspace's company name and customer name in the default template | M |
| DEA-018 | P2 | Not retested | Require name, title and a consent tick, and show them on the quote | S |
| DEA-019 | P2 | Not retested | Show the decline reason and suggest 'Revise quote' | S |
| DEA-020 | P2 | Not retested | Add create and edit, or hide the tab | S |
| DEA-021 | P2 | Not retested | Resolve IDs to names and format dates | S |
| DEA-022 | P2 | Not retested | Hide or finish the page | M |
| DEA-025 | P2 | Not retested | Hide Kits and Vendors until they can be created; add price books and custom product fields | L |
| FIN-015 | P2 | Not retested | Validate dates in the UI and API | S |
| FIN-016 | P2 | Not retested | Add delivered-quantity invoicing and a warning | M |
| FIN-017 | P2 | Not retested | Allow partial-quantity and amount credits, and refunds | M |
| FIN-018 | P2 | Not retested | Add a separate credited status | S |
| FIN-019 | P2 | Not retested | Allocate each milestone by tax category | M |
| FIN-020 | P2 | Not retested | Use one rounding policy with an explicit rounding line | M |
| FIN-021 | P2 | Not retested | Show the error beside the field | S |
| FIN-022 | P2 | Not retested | Check issuer details before sending | S |
| FIN-023 | P2 | Not retested | Ship a default policy and explain each decision | S |
| FIN-024 | P2 | Not retested | Require a reference and offer dual control | M |
| FIN-026 | P2 | Not retested | Include a safe customer summary and link | S |
| FIN-027 | P2 | Not retested | Show an access message and never zeros | S |
| FIN-028 | P2 | Not retested | Feed statements to reporting and show data freshness | M |
| FIN-029 | P2 | Not retested | Ask for the preferred handoff during setup and prompt the owner | S |
| FRT-010 | P2 | Not retested | Use one score, include rating and activity, lock manual edits, allow sorting | M |
| FRT-011 | P2 | Not retested | Move NEW to Working on first contact and add a status control to the lead page | S |
| FRT-012 | P2 | Not retested | Require a reason from a managed list and report on it | S |
| FRT-013 | P2 | Not retested | Let every user save personal views | S |
| FRT-014 | P2 | Not retested | Offer "Take this lead" beside Convert, and use the same conversion form in both places | S |
| FRT-015 | P2 | Not retested | Save it as a normal note | S |
| FRT-016 | P2 | Not retested | Show outcome, duration and names | S |
| FRT-017 | P2 | Not retested | Add a people picker to all note boxes | M |
| FRT-018 | P2 | Not retested | Add repeat rules and allow unlinked tasks | M |
| MCS-008 | P2 | Not retested | Filter before paging and counting; add an access explanation | M |
| MCS-009 | P2 | Not retested | Hide unavailable actions or grant a cadence permission | S |
| MCS-010 | P2 | Not retested | Reuse the server eligibility decision in the lead panel | S |
| MCS-011 | P2 | Not retested | Server-side preview with per-person reasons | M |
| MCS-012 | P2 | Not retested | Expose budget and actuals, ROI from verified attribution, and duplicate | M |
| MCS-013 | P2 | Not retested | Add campaign link and read access for the sourcing user | M |
| MCS-014 | P2 | Not retested | Separate run from export; add SLA and CSAT reports | M |
| MCS-015 | P2 | Not retested | Live countdown and timed refresh | S |
| MCS-016 | P2 | Not retested | Show minutes; exclude paused tickets | S |
| MCS-017 | P2 | Not retested | Customer summary card for ticket handlers | M |

**Already fixed, keep a regression test:** ADM-008, MCS-002, MCS-003

## Phase 4: Arabic, consistency and polish

- **Objective:** Arabic users can do the daily sales job; screens use one vocabulary.
- **Depends on:** Phase 1, so that text is translated once
- **Disciplines:** Frontend, design, localisation, accessibility, QA
- **Modules:** Localisation
- **Size:** 35 open items (23 S, 10 M, 2 L)
- **Business impact:** Needed before selling in Arabic. Supports the regional position.
- **Exit conditions:** Core sales pages are translated and checked by Arabic-speaking people. Accessibility scan has no serious finding.

| Issue | Severity | Status | Change required | Module | Size | Accepted when | Test |
|---|---|---|---|---|---|---|---|
| UXD-007 | P1 | Still present | Hide the switch or label it beta until core sales pages are translated; isolate mixed-direction dates | Localisation | L | Labels, buttons, statuses, dates and messages in Arabic | Browser test covering the steps above |

**P2, P3 and enhancements**

| Issue | Severity | Status | Change required | Size |
|---|---|---|---|---|
| UXD-011 | P2 | Not retested | Define what READ_ONLY sees and hide write actions | M |
| UXD-012 | P2 | Not retested | Decide from the server-side role and setup state, keep the redirect target, and use one landing page per role | S |
| UXD-013 | P2 | Not retested | Resolve ids server-side; add a test that fails when an id pattern is visible | M |
| UXD-014 | P2 | Not retested | Reuse the owner picker from Deals | S |
| UXD-015 | P2 | Not retested | Point the link to /settings/pipelines | S |
| UXD-016 | P2 | Not retested | Fall back to the creator as owner when no route matches, and offer a one-click "Assign to me" next to Convert | S |
| UXD-017 | P2 | Not retested | Base the status on recorded consent; label the current check "Contact allowed" | S |
| UXD-018 | P2 | Not retested | Shared unsaved-changes guard | M |
| UXD-019 | P2 | Not retested | Add a reset link, or state who to contact | M |
| UXD-021 | P2 | Not retested | Load real metadata and show a not-found page | S |
| UXD-022 | P2 | Not retested | Show names and include dependency state; show unconfigured integrations as "Not connected" instead of an error | S |
| UXD-023 | P2 | Not retested | Hide Feature Flags, System Map and AI Agents from customer workspaces; rename quote terms | M |
| UXD-024 | P2 | Not retested | Use the Deals table pattern and move routing notes to the record | M |
| UXD-025 | P2 | Not retested | Label each checkbox "resource, action"; name the row menus; fix the button text colour | S |
| UXD-026 | P2 | Not retested | Use pipeline order and hide rates without data | M |
| ADM-031 | P3 | Still present | Connect or hide the pages | S |
| BIX-018 | P3 | Not retested | Add drag and drop; do not query incomplete widgets | M |
| DEA-023 | P3 | Not retested | Block revenue splits over 100% | S |
| DEA-024 | P3 | Not retested | Add bulk Change owner | S |
| DEA-026 | P3 | Not retested | Use plain messages and show the customer as locked, with the reason | S |
| FIN-030 | P3 | Not retested | Use one money formatter and readable messages | S |
| FRT-019 | P3 | Not retested | Compact rows and move routing text to a tooltip | S |
| FRT-020 | P3 | Not retested | Show each error once, and stop reloading a record that was just handed over | S |
| MCS-018 | P3 | Not retested | Use a dash and a % sign | S |
| UXD-020 | P3 | Not retested | Check service logs around 18:22 UTC on 22 Dec 2026 | S |
| UXD-027 | P3 | Not retested | Allow standalone tasks or mark the field | S |
| UXD-028 | P3 | Not retested | Show notes on the card and accept minutes | S |
| UXD-029 | P3 | Not retested | Terminology list and one Reports home | M |
| UXD-030 | P3 | Not retested | Expire badges after one release | S |
| UXD-031 | P3 | Not retested | Set a title per page | S |
| UXD-032 | P3 | Not retested | Cancel queries on sign-out and use the profile name | S |
| UXD-033 | P3 | Not retested | Show "Not enough data" | S |
| MCS-019 | ENH | Not retested | Add merge, article insert and CSAT panel | L |
| UXD-034 | ENH | Not retested | Collapse empty fields, lead with relationships, hide renewal until won | M |

**Already fixed, keep a regression test:** ADM-032

## Merged issues

| Merged | Covered by |
|---|---|
| FIN-012 | LEAD-001 |
| UXD-003 | LEAD-001 |
| DEA-009 | FIN-004 |
| UXD-006 | FRT-009 |
| DEA-011 | BIX-002 |
| DEA-016 | FIN-001 |
| FIN-025 | DEA-007 |
| BIX-017 | FIN-018 |
| FRT-021 | UXD-005 |
