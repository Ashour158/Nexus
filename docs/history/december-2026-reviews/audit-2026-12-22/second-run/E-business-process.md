# E. Business-process assessment, second run

Status per issue is in the [register](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/second-run/C-issue-register.xlsx).

## Lifecycle map

| Handoff | What happens now | What is missing | Issues |
|---|---|---|---|
| Campaign to lead | Members and consent checks work | Lead does not carry cost or return | MCS-012, MCS-013 |
| Lead to owner | Assignment works | No route message when no rule matches | UXD-016 |
| First contact | Calls and tasks save | Blocked without consent, which cannot be added | FRT-R01 |
| Lead to customer and deal | History now follows. Lead page offers matching companies | List conversion skips matching and consent | FRT-006, FRT-R01 |
| Deal to quote | Products carry over | Full-price quote refused in two cases | DAT-R01, DEA-R02 |
| Pricing | No hidden discount, no currency mixing | Country tax | FIN-002 |
| Quote to approval | Reaches the seller's manager when a policy exists | Fails for a 25% discount in our workspace, which has no matching policy | FRT-007 |
| Approval to customer | Link and acceptance work | Customer PDF fails | DEA-R04 |
| Renegotiation | Rejected quotes can be revised; old links close | Price and products cannot change | DEA-005 |
| Acceptance to won deal | Optional switch wins the deal at the accepted total: 20,000 became 8,000 | Switch is off by default | DEA-010 fixed |
| Order to invoice | Due dates follow terms; milestones work | Partial billing | FIN-016 |
| Invoice to cash | Balances right | Refunds and aging buckets | FIN-017 |
| Customer to service | Breaches stay on record and the admin is told | Customer success is not told | MCS-004 |
| Service to health | None | Health ignores tickets | MCS-005 |
| Customer to renewal | Sales can create a renewal from a won deal | Customer success cannot | MCS-006 |
| Leaver or new owner | Records and access move | Quotes and customer access do not follow a changed deal owner | DEA-R03 |

## Stress scenarios

| # | Scenario | First audit | Now |
|---:|---|---|---|
| 1 | Complete enterprise sale | Partial | **Partial.** Quote to paid invoice works. The PDF, country tax and handover break it |
| 2 | Lost opportunity | Partial | **Partial.** Works in new workspaces, or after an administrator adds a Lost stage |
| 3 | Quote renegotiation | Fail | **Partial.** Old offers close, but a revision cannot change the price |
| 4 | Employee departure | Partial | **Partial.** Simulated by changing the owner. Quotes stay behind. No user was disabled in this run |
| 5 | Duplicate customer | Fail | **Partial.** Warning by name and, on the newest build, email. Files and VAT are lost in a merge |
| 6 | Several currencies | Fail | **Partial.** Kept apart and exact. A currency without a rate blocks a full-price quote |
| 7 | CEO's 12 questions | Fail | **Fail.** 3 answered, 1 partly, 1 wrong, 2 without an answer, 5 refused, as before |
| 8 | New employee's first day | Partial | **Partial.** Discounted quote still cannot be sent for approval |
| 9 | Settings change during business | Partial | **Partial.** A required field stops imports |
| 10 | Several people at once | Partial | **Pass where tested:** customers, contacts and deals. Leads have no edit form |

## Does it deliver the business outcome?

| Capability | Delivered? | Evidence |
|---|---|---|
| Lead management | Mostly | History carried over. Consent is a dead end |
| Deals | Mostly | Create deal: 12 clicks, 9.0 s |
| CPQ | Partly | One-line quote: 9 to 12 clicks, 18 to 23 s. Country tax missing |
| Approvals | Quotes yes, deals no | 71,234 deal won without approval |
| Reporting | Partly | 49 of 77 checks match |
| Automation | Partly | Escalation 8 of 8. Wizard 0 recorded runs from 7 workflows |
| Support | Partly | Breach shown about 5 s after the deadline |
| AI | No | 1 of 8 deal tests right |

Times come from scripts. A person will be slower.
