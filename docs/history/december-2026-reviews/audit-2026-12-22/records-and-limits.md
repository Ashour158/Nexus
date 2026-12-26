# Test records, settings left behind and limits

## Targets and what was created

Counts were read from the main workspace, Meridian, on 2026-12-22 after testing. Seed data was created through the application's own API. Testers then added records through the screens.

| Record | Target | Meridian | Met? |
|---|---:|---:|---|
| Companies | 30 | 65 | Yes |
| Individual customers | 10 | 11 | Yes |
| Contacts | 80 | 118 | Yes |
| Leads | 100 | 119 | Yes |
| Deals | 60 | 82 | Yes |
| Products | 40 | 43 | Yes |
| Product categories | 8 | 8 | Yes |
| Price books | 3 | 0 | No. No way to create one in the interface |
| Quotes | 30 | 35 | Yes |
| Quote revisions | 10 | 0 | No. Nexus has no revise function |
| Approval requests | 15 | 15 | Yes |
| Orders | 15 | 8 | No |
| Invoices | 15 | 4 | No |
| Tasks | 60 | 59 | One short |
| Calls and meetings | 80 | 13 | No |
| Notes | 50 | 4 on the notes list | No. A further 119 note-type entries are on the activity list; many may be written by the system |
| Documents | 20 | Not counted | No. Uploads failed on the first build |
| Campaigns | 5 | 3 | No |
| Segments | 8 | 1 | No |
| Cadences | 5 | 0 | No. Marketing roles are refused |
| Workflows | 10 | 0 here | No. A few were built in the settings workspace |
| Tickets | 30 | 29 | One short |
| Knowledge articles | 10 | 2 | No |
| Custom fields | 20 | 0 here | No. Tested in the settings workspace |
| Custom modules | 3 | 0 | No. The plan allows none |
| Custom reports | 15 | Not counted | No |
| Custom dashboards | 5 | 10 | Yes |

## Workspaces used, all ours

Meridian (main), Meridian Config Lab (settings), Meridian Data Lab (import and merge), QA Walkthrough and Meridian Fresh Build. No existing customer workspace was opened.

## Settings left in place

- Meridian: Kuwait 5% and Saudi 10% tax, a rate of 1 KWD to 3.25 USD, one 5% commission plan, test approval and credit policies, one credit override to 24 December 2026, three December quotas and one locked forecast.
- Config Lab: a required deal field, a renamed stage, extra pipelines and rules.
- One Meridian test user is disabled on purpose.

These workspaces can be deleted. We did not delete them.

## Limits

- **All testers were AI agents.** Nobody has watched a real salesperson use this.
- Most first findings are from build `f810dcda`. The pilot moved to `07280b37` during the audit. P0 issues and most P1 issues were checked again; 115 issues, including 11 P1, were not.
- Of 791 coverage rows, 376 are "Unverified", which mostly means the page was only opened.
- Some steps were done through the API with the same user's own session. Notes say where.
- A setup mistake of ours left users without managers at first. Affected results were discarded and repeated.
- Our browser's network blocked some page files. That was worked around and is not reported as a fault.
- No real email, payment, tax submission or outside account was used. No load or penetration test was done.
- Codex's findings are credited to Codex, and our own check is shown beside each one.
