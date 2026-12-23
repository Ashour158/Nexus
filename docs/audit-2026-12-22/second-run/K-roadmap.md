# K. Roadmap

Every open P0 and P1 appears once. Size is an estimate by AI reviewers (S, M, L), not a calendar promise. Status is from this second run.

## Phase 0: wrong tax, runaway rules and lost files

- **Goal:** A quote carries the right tax, one rule cannot run away, and no file or value is lost.
- **Depends on:** Start here
- **Size:** 6 critical or high, 0 smaller

| Issue | Severity | Status | Problem | Change required | Size | Done when |
|---|---|---|---|---|---|---|
| FIN-002 | P0 | Still present | Configured country tax rate is ignored | Resolve jurisdiction from the billing or shipping country and show the matched rate on the quote | M | 5% of $950 = $47.50 |
| ADM-R01 | P1 | New | One simple automation rule can update the same deal endlessly | Do not trigger on updates that change nothing, stop repeated self-triggering, and warn when saving such a rule | M | The rule runs once and stops when nothing changes, or the system stops the loop and says so |
| DAT-001 | P1 | Partly fixed | Account merge orphans quotes, invoices, contracts and tickets | Block merge until finance and ticket re-parenting is reliable and reconciled | L | Every related record, including finance and support, moves to the surviving account |
| DAT-021 | P1 | Partly fixed | Merge discards the losing record's values without warning | Preserve non-empty values; log the merge | M | Fill blanks or show conflicts |
| DAT-R02 | P1 | New | Contact document upload always fails | Use the same storage upload as leads and accounts | S | File stored and downloadable, as on leads, deals and accounts |
| DEA-R04 | P1 | New | Customer cannot download the quote PDF | Serve the already prepared package | M | The quote PDF downloads |

**Smaller items:** none

## Phase 1: a dependable sale and numbers that agree

- **Goal:** A rep, manager, finance user and CEO complete one sale and read the same figures.
- **Depends on:** Phase 0
- **Size:** 24 critical or high, 47 smaller

| Issue | Severity | Status | Problem | Change required | Size | Done when |
|---|---|---|---|---|---|---|
| ADM-038 | P1 | Still present | An approval process for deals is saved but never applied | Apply processes to deal stage changes, or offer only modules that are enforced | M | The deal waits for approval and cannot be won until the manager decides |
| BIX-001 | P1 | Partly fixed | Custom dashboards and blank reports count every change to a record, not the record | Make current state per record the default for every dataset; offer event history as a separate, clearly named dataset | L | After the same steps every Sum shows 25,000 and Count shows 1; a won-deals report by record is possible |
| BIX-002 | P1 | Partly fixed | Deals cannot be recorded as lost | Ship a Lost stage in the default pipeline, add a stage type to the editor, and add a Mark lost action with a required reason | M | Marking a deal lost removes it from open pipeline and changes win rate and lost reasons after reload |
| BIX-003 | P1 | Partly fixed | "Share with my team" never shares a dashboard | Use one field name; show who can see each dashboard | S | A dashboard ticked as shared is visible to a colleague after reload |
| BIX-004 | P1 | Partly fixed | One deal in a currency without an exchange rate switches off money reports and widgets | Exclude and count unrated records, name the currency, and link to a rate screen | M | With one unrated deal, reports show rated totals plus "1 deal excluded: KWD" |
| BIX-R01 | P1 | New | Revenue dataset still counts deals that were reopened after being won | Use the latest outcome per deal | M | After reopening, the Revenue total falls by that deal |
| BIX-R07 | P1 | New | CEO sees zeros on Win / Loss, Sales Funnel, Pipeline Analytics and Sales reports | Apply the same visibility rule as /analytics; show no access instead of 0 | M | For the CEO the four pages equal /analytics |
| BIX-R08 | P1 | New | Leaderboard shows company-wide sales to a user who may see no deals | Apply the same rule as the other sales pages, or make the leaderboard a stated exception | S | The viewer with 0 visible deals sees an empty leaderboard |
| BIX-R09 | P1 | New | Pipeline board leaves out deals beyond the first 100 and shows column totals as if complete | Total on the server and load further deals per column | M | With 112 deals the column counts and totals equal the records |
| DAT-019 | P1 | Partly fixed | Cleared account fields are not saved | Send null for cleared fields | S | Phone is blank |
| DAT-R01 | P1 | New | Full-price quote cannot be created when its currency has no exchange rate, and the error asks for a discount reason the form does not offer | Name the missing rate in the error; do not ask for a discount reason when there is no discount | S | Quote is created, or the message says an exchange rate is missing |
| DEA-003 | P1 | Partly fixed | Changing any approval tier or margin rule strands open quotes, including ones a manager has just approved | Keep the policy version the quote was priced under, or offer one-click Reprice; warn approvers and admins | M | After a tier is added, an open quote can be repriced and submitted from its own page |
| DEA-004 | P1 | Partly fixed | Approval tiers and margin rules are enforced but never listed, so admins cannot see or remove them | Fix both reads and add an end-to-end create/list/remove test | S | A tier and a rule added in the UI are listed after reload and can be removed |
| DEA-005 | P1 | Partly fixed | There is no way to edit or revise a quote; rejected, approved and draft quotes can only be duplicated | Add 'Revise' that copies lines into an editable new revision, supersedes the old one and shows a price comparison | L | A rejected quote can be revised, resubmitted and accepted under one quote number, and the old link refuses |
| DEA-008 | P1 | Partly fixed | Quotes that break a margin rule fail approval routing | Validate that the chosen role has at least one active user when saving a rule; show the missing role on the quote | M | Saving a rule with an unstaffed role warns the admin, and a staffed one routes the quote |
| DEA-R03 | P1 | New | New deal owner is told there are no quotes | Move open quotes with the deal, or give the deal owner access; never show an empty list when records are hidden | M | New owner sees and can act on the quotes and customer |
| FIN-006 | P1 | Still present | Finance role cannot see any customer, so it cannot create contracts | Give Finance read access to billed accounts by default | S | Finance can find the customers it bills |
| FIN-008 | P1 | Partly fixed | The invoice report fails, so billed value cannot be reported | Make the invoice dataset available and reconcile it with the invoice register | M | Billed totals by month |
| FIN-010 | P1 | Partly fixed | Raw record ids replace names, including on the customer PDF | Resolve names on the server and use the seller company as the issuer | S | Customer, deal, quote and product names |
| FIN-R01 | P1 | New | Billed report leaves out milestone invoices | Publish the same event for both invoice types and backfill | M | Every issued invoice is counted: $41,764.40, 11 invoices |
| FRT-006 | P1 | Partly fixed | Converting a lead creates a second company when one with that name exists | Preselect an exact match and warn, without revealing details, when another rep owns the company | M | Exact name match needs an explicit choice before a new company is created |
| FRT-007 | P1 | Still present | Discounted quote cannot be sent for approval, and the rep is told only to retry | Ship a default rule that sends requests to the rep's manager, and say "Ask your administrator" instead of "Retry" | M | In a new workspace a 25% discount reaches the rep's manager without setup |
| FRT-R01 | P1 | New | A lead saved without consent cannot be called, emailed or converted, and consent cannot be added later | Add a consent control with date and source to the lead page; apply one conversion rule on the server | M | Consent recorded on an existing lead enables Call, Email and Convert after reload, and the list follows the same rule |
| LEAD-001 | P1 | Partly fixed | Executive dashboard opens in the wrong currency and hides almost the whole pipeline | Default to the workspace base currency, remember the user's choice, show a notice with deals in other currencies, and offer a converted total with rate and date | S | With base USD and deals in USD and KWD, the dashboard opens in USD, shows 60 active deals and states that 1 KWD deal is excluded or converted |

**Smaller items:** FIN-015, FIN-016, FIN-017, FIN-018, FIN-019, FIN-021, FIN-022, FIN-023, FIN-024, FIN-026, FIN-027, FIN-028, FIN-029, BIX-005, BIX-006, BIX-007, BIX-008, BIX-009, BIX-010, BIX-011, BIX-012, BIX-013, BIX-014, BIX-015, BIX-016, DEA-013, DEA-014, DEA-015, DEA-017, DEA-018, DEA-019, DEA-020, DEA-021, DEA-022, DEA-025, FIN-R02, FIN-R03, FIN-R04, FIN-R05, FIN-R06, DEA-R05, DEA-R06, BIX-R02, BIX-R03, BIX-R05, BIX-R06, BIX-R10

## Phase 2: access, administration and clean data

- **Goal:** An administrator can control access, imports and privacy requests without help.
- **Depends on:** Phase 0
- **Size:** 8 critical or high, 47 smaller

| Issue | Severity | Status | Problem | Change required | Size | Done when |
|---|---|---|---|---|---|---|
| ADM-004 | P1 | Still present | Sharing rules and company-wide access do not show records to sales reps | Apply sharing in lists, search and edits as well as single records | L | Shared records appear in lists and search and allow the granted access |
| ADM-011 | P1 | Partly fixed | There is no usable record of administrator changes | Record and show every setup change with old and new values | L | Each change shows who, when, old value and new value |
| ADM-043 | P1 | Still present | A GDPR erasure request stays pending and nothing is erased | Process requests with a visible status, due date and completion record, and keep one erasure page | M | The request is completed or assigned to someone, and the person's data is removed or masked |
| DAT-010 | P1 | Partly fixed | Account import accepts only name, website, industry, phone and external ID | Expose full field sets, custom fields and owner mapping | L | Core customer fields can be mapped |
| DAT-011 | P1 | Partly fixed | Exports omit most fields and cannot be used to update records | Export all permitted fields with labels; match on Nexus id | M | Complete export; re-import matches by id |
| DAT-R03 | P1 | New | A required account custom field makes every account import fail | Allow custom field destinations for accounts, contacts and deals; validate in preview. Lead version is already in the register (admin area) | M | Column can be mapped, or the preview explains the block |
| DAT-R05 | P1 | New | Contact Consent tab fails and then says there are no consent records | Fix the consent read; show an error state, not an empty state | M | Consent history is shown |
| UXD-004 | P1 | Partly fixed | Global search never returns contacts, although its placeholder promises them | Index contacts (name, email, normalised phone), quotes and products | M | Contact Nour Farouk is returned |

**Smaller items:** DAT-009, DAT-015, DAT-016, DAT-017, DAT-018, DAT-022, DAT-023, DAT-024, DAT-025, DAT-026, DAT-027, DAT-028, ADM-005, ADM-006, ADM-013, ADM-015, ADM-016, ADM-017, ADM-018, ADM-019, ADM-020, ADM-021, ADM-022, ADM-023, ADM-024, ADM-025, ADM-026, ADM-027, ADM-028, ADM-030, ADM-034, ADM-035, ADM-037, ADM-039, ADM-040, ADM-041, ADM-042, ADM-044, DAT-R04, DAT-R06, DAT-R07, DAT-R08, ADM-R03, ADM-R04, ADM-R05, ADM-R06, ADM-R07

## Phase 3: rules that run, service and marketing links

- **Goal:** Saved rules act, and service data reaches sales.
- **Depends on:** Phases 1 and 2
- **Size:** 7 critical or high, 25 smaller

| Issue | Severity | Status | Problem | Change required | Size | Done when |
|---|---|---|---|---|---|---|
| ADM-009 | P1 | Still present | A workflow built in the Workflow Rules wizard never runs | Make the wizard use the working automation engine, or hide it | L | Three runs and three tasks |
| ADM-014 | P1 | Partly fixed | Custom modules cannot be created and the message blames permissions | State the plan limit up front, and enable modules for the pilot if they are part of the offer | M | Modules are created, or the plan limit is explained before starting |
| ADM-R02 | P1 | New | Blueprint cannot be set up on screen, and its rules do not stop a deal | Add playbook creation, enforce guards on every stage move, and show the reason when a move is refused | L | An administrator can create a blueprint, and a deal that fails a guard cannot move |
| FRT-003 | P1 | Still present | Calendar does not work for sales reps | Save meetings in the CRM first, sync to Google only when connected, and show CRM activities in the calendar | M | A rep with no Google link saves a meeting and sees it after reload |
| MCS-005 | P1 | Partly fixed | Account health is a constant 70 "AT_RISK" for new customers and ignores tickets | Show "Not enough data"; add tickets, breaches, CSAT and renewal date; list contributing factors | M | New account shows no score; a breached ticket lowers it with a visible reason |
| MCS-006 | P1 | Still present | Customer success cannot turn a customer into a renewal opportunity | Add "Request renewal" from account and ticket, and read-only contract dates for CS | M | CS action creates an owned renewal linked to account and contract |
| MCS-007 | P1 | Partly fixed | Saved segments cannot select leads or consent and are not used by campaigns | Field picker, lead module, eligibility counts, "Use segment" in campaigns | L | One saved segment shows total, eligible and suppressed, and can fill a campaign |

**Smaller items:** FRT-002, FRT-009, FRT-010, FRT-011, FRT-012, FRT-013, FRT-014, FRT-015, FRT-016, FRT-017, FRT-018, MCS-004, MCS-008, MCS-009, MCS-010, MCS-012, MCS-013, MCS-014, MCS-016, MCS-017, FRT-R02, FRT-R03, FRT-R04, FRT-R05, MCS-R01

## Phase 4: Arabic and polish

- **Goal:** Arabic users can do the daily sales job.
- **Depends on:** Phase 1, so text is translated once
- **Size:** 1 critical or high, 49 smaller

| Issue | Severity | Status | Problem | Change required | Size | Done when |
|---|---|---|---|---|---|---|
| UXD-007 | P1 | Partly fixed | Arabic mode translates only part of the menu; page content is 0 to 1% Arabic | Hide the switch or label it beta until core sales pages are translated; isolate mixed-direction dates | L | Labels, buttons, statuses, dates and messages in Arabic |

**Smaller items:** FIN-030, UXD-009, UXD-010, UXD-011, UXD-012, UXD-013, UXD-014, UXD-015, UXD-016, UXD-018, UXD-019, UXD-022, UXD-023, UXD-024, UXD-025, UXD-026, UXD-027, UXD-028, UXD-029, UXD-030, UXD-031, UXD-032, UXD-033, UXD-034, BIX-018, ADM-031, DEA-023, DEA-024, DEA-026, FRT-019, FRT-020, MCS-018, MCS-019, FIN-R07, FIN-R08, DAT-R09, DAT-R10, ADM-R08, ADM-R09, DEA-R07, DEA-R08, DEA-R09, BIX-R11, FRT-R06, FRT-R07, UXD-R02, UXD-R03, UXD-R04, UXD-R05

