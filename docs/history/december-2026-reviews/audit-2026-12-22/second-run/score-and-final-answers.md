# Score, final answers and decision, second run

## Score: 58 out of 100 (first audit: 46)

The points are AI reviewer judgement. **A score never overrides an open critical defect**, and FIN-002 is open.

| Category | Weight | First | Now | Why | Confidence |
|---|---:|---:|---:|---|---|
| Core CRM and sales lifecycle | 15 | 8.5 | 10.5 | Lead history now carries over and pipelines can be won and lost. Handover hides quotes (DEA-R03), consent is a dead end (FRT-R01) | High |
| Business logic and wiring | 15 | 6.0 | 8.5 | Older offers close and the won amount follows acceptance. Deal approvals and renewals still do not connect (ADM-038, MCS-006) | High |
| Data integrity and governance | 12 | 4.5 | 7.0 | Overwrites and lead files fixed, merge mostly fixed. Contact files, consent history and VAT are not (DAT-R02, DAT-R05, DAT-021) | High |
| Usability and experience | 10 | 6.0 | 6.5 | Sessions, search and saves better. Score tab crashes, forms in English | Medium |
| Finance, CPQ and quote-to-cash | 10 | 4.0 | 6.0 | Sums, currencies and due dates right. Country tax open (FIN-002), customer PDF fails | High |
| Reporting and dashboards | 10 | 4.5 | 5.5 | 49 of 77 checks match, up from 35. CEO sees zeros, board and revenue data wrong | High |
| Workflow and automation | 8 | 3.5 | 3.5 | Escalations now run. Wizard and approvals do not, and a rule can run away (ADM-R01) | High |
| Roles and administration | 5 | 2.5 | 3.0 | Invitations and part of the setup audit work. Sharing does not (ADM-004) | High |
| Marketing and customer success | 5 | 2.0 | 2.5 | False revenue refused, segments cover leads. No renewals, segments not used by campaigns | Medium |
| AI and decision support | 5 | 2.0 | 2.0 | 1 of 8 deal tests right, 1 partly. False advice about deal size removed | Medium |
| Reliability and readiness | 5 | 2.5 | 3.0 | 75 of 75 page loads worked, idle sessions return. No load or recovery test | Low |
| **Total** | **100** | **46.0** | **58.0** | | |

## The 20 final questions

1. **Is Nexus a genuinely usable CRM today?** Partly. It works for leads, deals, tasks and US dollar sales. It is not safe where country tax applies.
2. **Can a real sales team operate with it?** A small supervised team can. Without supervision, handovers hide quotes and approvals can be skipped.
3. **Can a sales manager trust its pipeline?** Yes on Deals, Forecast and the Sales dashboard. No on the board once there are more than 100 deals.
4. **Can the CEO trust its dashboards?** No. The CEO sees zeros or nothing on four pages, and 3 of 12 questions were answered.
5. **Can Finance trust its calculations?** Sums, balances, due dates and currencies, yes. Country tax and the billed report, no. Finance also cannot see customers.
6. **Can administrators govern it?** Partly. The setup audit now covers user changes, but not rules, fields or pipelines, and never the old and new value.
7. **Does it enforce the business process?** For quotes, orders and invoices, mostly. For deals, no: a rep won a 71,234 deal without approval.
8. **Does it reduce manual work?** More than before: lead history, due dates and won amounts now carry over. Changing a price still means a new quote.
9. **Does it provide meaningful intelligence?** Little. Only repeated close-date changes were flagged as a risk. One contact, below cost and three urgent tickets were missed.
10. **Is it one product or a set of modules?** Lead to paid invoice is now one product. Service, marketing and administration still feel separate.
11. **Which capabilities are mature?** Deal editing, save conflicts, invoice and payment controls, quote approvals, file storage, escalations and Forecast.
12. **Which are superficial?** Customer health, deal health, vendors, kits, system status and executive trends.
13. **What should be hidden for now?** Workflow Rules wizard, deal approval processes, Blueprint, Win / Loss for the CEO, calendar sync, and customer merge for customers with files.
14. **What is unnecessarily complicated?** Several approval and automation screens, five reporting areas and the long customer form.
15. **What is missing?** Quote revisions with new prices, refunds, aging buckets, partial billing, renewals for customer success, consent on an existing lead and a price-book screen.
16. **What could make a customer cancel in the first month?** A quote without tax, a customer who cannot open the PDF, a runaway rule, or a CEO looking at zeros.
17. **What could block a move from Zoho or Salesforce?** Import has no place for VAT, owner or customer type. An unchanged export cannot be imported again. Custom fields cannot be imported.
18. **What are the 20 highest-impact improvements?** Listed below.
19. **What is the shortest responsible path to launch?** Close Phase 0, close Phase 1, run one supervised customer in one country, hide unfinished features, then widen.
20. **What would make it world-class?** One dependable flow from quote to approval, local tax and invoice, in Arabic and English, with figures that always agree and a full record of every change.

### The 20 highest-impact improvements

| # | Improvement | Issues |
|---:|---|---|
| 1 | Match customer country to the tax zone, and stop the quote when no rate matches | FIN-002 |
| 2 | Stop rules from triggering themselves | ADM-R01 |
| 3 | Let customers download the quote PDF | DEA-R04 |
| 4 | Make every deal page use one visibility rule, and say "no access" instead of zero | BIX-R07, BIX-R08, FIN-006 |
| 5 | Count every issued invoice and only current wins | FIN-R01, BIX-R01 |
| 6 | Move quotes and customer access with the deal owner | DEA-R03 |
| 7 | Enforce deal approvals | ADM-038 |
| 8 | Accept a full-price quote without a discount request | DAT-R01, DEA-008 |
| 9 | Give discounted quotes a working approval route from the start | FRT-007, DEA-003 |
| 10 | Allow price, quantity and product changes in a revision | DEA-005 |
| 11 | Record consent on an existing lead, and use one conversion rule | FRT-R01, FRT-006 |
| 12 | Fix contact files and consent history | DAT-R02, DAT-R05 |
| 13 | Keep files and VAT numbers in a merge | DAT-001, DAT-021 |
| 14 | Show all deals and true totals on the board | BIX-R09 |
| 15 | Make the Workflow Rules wizard run | ADM-009 |
| 16 | Make sharing rules reach lists and search | ADM-004 |
| 17 | Record all setup changes with old and new values | ADM-011 |
| 18 | Import VAT, owner, type and custom fields, and accept our own exports | DAT-010, DAT-011, DAT-R03 |
| 19 | Finish privacy erasure requests | ADM-043 |
| 20 | Renewals and ticket-aware health for customer success | MCS-005, MCS-006 |

## Decision

# LIMITED PILOT ONLY

The product moved forward clearly. One open defect still leaves tax off customer documents, and 45 high-priority issues affect approvals, reports, handover and data. A supervised pilot in US dollars, for sales where no tax applies, is reasonable. General sale is not.
