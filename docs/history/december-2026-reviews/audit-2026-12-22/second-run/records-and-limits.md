# Test records, settings left behind and limits, second run

## Limits

- **All testers were AI agents.** Nobody has watched a real salesperson use Nexus.
- The build changed during the run. Of 46 open critical and high issues, 29 were checked again on `1a1328c7`. The other 17 were last checked on `af48595a`: LEAD-001, FIN-008, DAT-010, DAT-011, DAT-R03, BIX-001, BIX-002, BIX-004, ADM-009, ADM-011, DEA-003, DEA-004, DEA-005, DEA-008, FRT-006, MCS-005 and MCS-007. The register gives the build for every issue.
- Most issues marked fixed were checked on `af48595a` and not repeated on `1a1328c7`.
- Two first-audit issues were not retested: UXD-011 and DEA-013.
- The GitHub deployment of `af48595a` was marked failed, although its web pages were served. It may not have been complete. The deployment of `1a1328c7` was marked successful.
- 346 of 510 coverage rows are "Unverified": the page was opened only.
- Some steps used the API with the same test user's session. The register says where.
- Several first-audit targets are still not met, including knowledge articles, cadences and custom modules. Those were refused by role or plan.
- The severity of some issues was lowered by the lead reviewer or testers. The register shows both values. BIX-002 is the main one: an administrator can now add a Lost stage.
- No real email, payment, tax submission or outside account was used. No load or penetration test was done.

## Records added in this run

| Area | Main records |
|---|---|
| Finance | 11 deals, 14 quotes, 10 orders, 13 invoices, 6 payments, 5 customers |
| Enterprise sales | 6 deals, 9 quotes, 1 order |
| Leads | 10 leads, 4 conversions, 22 calls, 21 meetings, 44 notes |
| Reports | 18 saved reports, 5 dashboards, 11 deals, 3 tickets |
| Service and marketing | 32 tickets, 5 campaign drafts, 7 segments |
| Data lab | 32 customers, 7 deals and 22 files left in place |
| Settings lab | 6 workflows, 4 rules, 6 deals |
| Lead reviewer | About 30 small records whose names start with V2 or V3, and one new empty workspace |

## Settings left changed, in our own workspaces

- Meridian: Kuwaiti dinar added as a currency, one credit override until 25 December 2026, and one locked forecast for the first quarter of 2027.
- Settings lab: extra pipeline and stages, one leftover field rule, and test rules that are switched off.
- Data lab: a Lost stage was added and one deal room stays published.

The setting that wins a deal when a quote is accepted was switched on for one test and switched off again. The looping rule used in the last check was deleted.

One tester's script showed temporary passwords of our own lab users in its private log. They are not in these files. Those accounts should be reset or deleted with the workspace.
