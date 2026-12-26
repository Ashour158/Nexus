# A. Executive summary

**Decision: LIMITED PILOT ONLY.** Nexus is not ready for general sale. Score: **46 out of 100**.

> **Newer results:** see the [23 December update](UPDATE-2026-12-23.md). Most critical issues below were fixed by pull request 430, but configured tax is still wrong.

Build judged: `07280b37` on the staging pilot, 2026-12-22. All testers were AI agents using made-up companies in separate test workspaces.

## Verdict

Nexus can carry one US-dollar sale from deal to paid invoice. In the main test, 10 units at $1,000 with 25% off and 10% tax gave $7,500 net, $750 tax and $8,250 total on every document that showed those figures.

It cannot be trusted outside that narrow path. It charges 10% tax where no tax is set, ignores a configured tax rate, prices foreign-currency products one for one, and takes 5% off list prices without saying so. It can also lose record history in a merge and lose edits when two people save the same customer.

## Open critical problems

| Issue | What happens | On the current build |
|---|---|---|
| FIN-001 | A US customer with no tax set up is charged 10% | Still present |
| FIN-002 | Kuwait set to 5% is charged 10% | Still present |
| FIN-003 | A product priced in Egyptian pounds goes on a dollar quote at the same number | Still present |
| FIN-004 | List-price quotes silently lose 5% | Still present |
| UXD-001 | Pipeline Analytics adds Kuwaiti dinars to dollars one for one | Still present |
| DAT-001 | Merging two customers leaves quotes, invoices, contracts and tickets behind | Still present |
| DAT-002 | A second person's save silently overwrites the first on customers and contacts | Still present |
| DAT-003 | A document added to a lead keeps the name but not the file | Still present on leads; deals not retested |
| BIX-001 | Old custom dashboards count every change, not every record | Fixed for new widgets only |
| BIX-002 | Deals cannot be marked lost | Fixed for new workspaces only |

## Issue count

| Severity | Still present | Partly fixed | Not retested | Not reproduced | Fixed | Total |
|---|---:|---:|---:|---:|---:|---:|
| P0 | 8 | 2 | 0 | 0 | 1 | 11 |
| P1 | 51 | 7 | 11 | 2 | 6 | 77 |
| P2 | 18 | 1 | 86 | 0 | 1 | 106 |
| P3 | 1 | 0 | 16 | 0 | 1 | 18 |
| Enhancement | 0 | 0 | 2 | 0 | 0 | 2 |

"Not retested" is not a pass. It means the issue was found on the earlier build `f810dcda` and not checked live again.

Two severities were lowered from P0 to P1 by the lead reviewer, and you may disagree:
- **DEA-001**, two quotes on one deal can both become orders: the seller can prevent it by voiding the older quote.
- **MCS-001**, invented campaign revenue: it stayed on the Marketing page. It is now fixed.

## Strengths

- Quote arithmetic, order, invoice and payment balances are right in US dollars.
- Issued invoices are locked. Duplicate invoices, overpayments and wrong-currency receipts are refused.
- Manager, two-level and delegated approvals work.
- Customers can accept a quote without signing in, and voided links are refused.
- Deals refuse an out-of-date save. Forecast and the main Analytics page matched the raw records.
- Marketing consent is enforced by the server.
- Moving a leaver's customers, leads, deals and tasks works, and accounts can now be disabled.
- The new release fixed 9 of the reported issues, 7 of them P0 or P1.

## Weaknesses

- Totals disagree between pages, and two dashboards open in the wrong currency.
- Settings can be saved that do nothing: escalations, deal approvals, the Workflow Rules wizard, scoring rules.
- Sales reps can find other reps' leads, deals and customers through search.
- There is no usable record of what administrators changed.
- Arabic covers part of the menu. The four pages rechecked had no Arabic in their content.
- Quotes cannot be revised, only duplicated.

## Business risks

| Risk | Consequence |
|---|---|
| Wrong tax on issued documents | Correction work, customer disputes and possible tax exposure |
| Hidden 5% discount | About $50 lost per $1,000 quoted at list price |
| Misstated pipeline | Poor hiring and cash decisions |
| Lost history and files | Disputes that cannot be answered |
| Rules that do not run | Large deals closed without the approval management set up |

## Conditions for the pilot

1. One company, one country, US dollars only, one sales team, with someone from the Nexus team watching daily.
2. No customer-facing quote or invoice comes from Nexus until FIN-001 to FIN-004 are fixed and retested.
3. Turn off or forbid customer merge and lead document upload. One owner edits each customer record.
4. Use Forecast and the main Analytics page for numbers. Hide Pipeline Analytics, the sales funnel and older custom dashboards.
5. Use a new workspace, so that deals can be marked lost.
6. Clear and explain the message backlog that Codex reported (191 failed messages). We did not verify it.

## Conditions before the first paying customer

Phase 0 and Phase 1 of the [roadmap](K-roadmap.md) closed and retested, plus the items in the [go-live checklist](L-go-live-checklist.md).
