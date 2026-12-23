# A. Executive summary, second run

**Decision: LIMITED PILOT ONLY.** Score: **58 out of 100** (first audit: 46).

Builds: most tests ran on `af48595a`. A newer build, `1a1328c7`, reached the pilot during the run, and 29 of the 46 open critical and high issues were checked again on it. All testers were AI agents using made-up companies in our own test workspaces.

## Verdict

The last three releases fixed real problems. Of the 11 critical issues in the first audit, 7 are fixed, 3 are partly fixed and now rated high, and 1 is still open. Hidden discounts, invented tax, one-for-one currency mixing and silent overwrites of customer records are gone.

Nexus is still not ready for general sale. A customer set to Kuwait or Saudi Arabia in the normal form is charged no tax, even when a rate is set up. We also found 56 further problems that are still open, 14 of them high.

## The open critical problem

**FIN-002: country tax is not applied.** Kuwait is set to 5% and Saudi Arabia to 10%. Quotes of $1,000 showed $0 tax for both. A customer record holding the code "KW" was taxed correctly. The normal form saves the country name. The tax zones hold country codes. The pricing step now warns, but does not stop the quote. On the earlier build a $7,000 Saudi sale reached a draft invoice without its $700 tax.

## What changed since the first audit

| First-audit issues | Fixed | Partly fixed | Still present | Not reproduced | Not retested | Total |
|---|---:|---:|---:|---:|---:|---:|
| Critical (P0) | 7 | 3 | 1 | 0 | 0 | 11 |
| High (P1) | 39 | 29 | 8 | 1 | 0 | 77 |
| Medium (P2) | 7 | 10 | 87 | 0 | 2 | 106 |
| Low (P3) | 1 | 1 | 15 | 1 | 0 | 18 |
| Enhancement | 0 | 0 | 2 | 0 | 0 | 2 |

**Open now, counting new issues:** 1 critical, 45 high, 134 medium, 32 low, 2 enhancements.

## New high-priority problems still open

| Issue | What happens |
|---|---|
| ADM-R01 | One simple rule updated the same deal 62 times in about 6 seconds, until the rule was switched off |
| DEA-R04 | The customer cannot download the quote PDF (error 502) |
| DEA-R03 | A new deal owner is told there are no quotes and cannot open the customer |
| DAT-R01 | A full-price quote is refused when its currency has no rate or its margin is low, with an error about a discount |
| DAT-R02, DAT-R05 | Contact file upload and the contact Consent tab both fail |
| DAT-R03 | A required customer field makes every customer import fail. Not repeated on the newest build |
| FRT-R01 | A lead saved without consent cannot be contacted, and consent cannot be added. The list still lets it be converted |
| FIN-R01 | The billed report misses milestone invoices: $37,635.50 against $41,764.40 |
| BIX-R01 | The revenue data counts reopened deals: $300,500 for 15 against $244,000 for 12 |
| BIX-R07 | The CEO sees zeros or nothing on four sales pages while 114 deals exist |
| BIX-R08 | A viewer who is shown no deals sees company revenue on the leaderboard |
| BIX-R09 | The pipeline board leaves out deals after about 100 and does not say so |
| ADM-R02 | Blueprint has no way to create a process on screen |

Two more new high-priority problems were found on `af48595a` and are fixed in `1a1328c7`: a refused acceptance shown as recorded (DEA-R01), and $0 for the Proposal stage in the funnel (BIX-R04).

## Strengths

- Every quote, order and invoice checked added up, apart from the missing country tax. Dinars keep three decimals on documents.
- Customers, contacts and deals refuse an out-of-date save.
- Merging moves tickets, deals, contacts, contracts, invoices, quotes and orders.
- Files are really stored. Downloads matched the originals.
- Calls, notes and tasks follow a converted lead.
- Only one of several competing quotes can be accepted. A won deal can take the accepted total.
- Setup templates work in a new workspace, and new workspaces have a Lost stage.
- Hidden deal amounts no longer show in the timeline on the newest build.

## Weaknesses

- Executives still cannot trust the reports: 18 of 77 dashboard and report checks failed (33 before), and 3 of 12 plain CEO questions were answered (3 before).
- Deals of 70,000 and 71,234 were won by a sales rep although an approval process was set up.
- Workflow Rules saved in the wizard do not run.
- Price, quantity and products cannot be changed when a quote is revised.
- Arabic now covers most daily pages but not the forms or settings.

## Conditions for the pilot

1. One company, one country, US dollars, one sales team, watched daily.
2. No real quote or invoice where tax applies until FIN-002 is fixed and retested.
3. No automation rule that updates the same record type that starts it.
4. Use Reports, Analytics, Forecast and the Sales dashboard for numbers. Do not use Win / Loss, the board totals or the billed report.
5. Send the quote PDF to customers by hand.
6. Use a new workspace, so that deals can be marked lost.

Before a first paying customer: Phases 0 and 1 of the [roadmap](K-roadmap.md) and the [checklist](L-go-live-checklist.md).
