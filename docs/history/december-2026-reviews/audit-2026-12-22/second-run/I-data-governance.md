# I. Data governance assessment, second run

**Overall: improved, not ready.** The worst losses are fixed. Contact records, privacy requests and the change record are still weak.

| Area | Works now | Still fails | Issues |
|---|---|---|---|
| Editing together | Customers, contacts and deals refuse an old save | Leads have no edit form | DAT-002 fixed |
| Merging | Finance, contract and ticket records move | Uploaded files and the VAT number are lost | DAT-001, DAT-021 |
| Duplicates | Warning by name, and by email on the newest build | Creating through the API gives no warning. VAT is not matched | DAT-009 |
| Files | Lead, customer and deal files match the originals | Contact upload fails | DAT-R02 |
| Clearing a field | Phone | Email, website and VAT keep their old value without a message | DAT-019 |
| Import | 11 fields map correctly; undo works | No VAT, owner, type or custom fields | DAT-010, DAT-R03 |
| Export | 26 customer columns | No VAT or payment terms; cannot be imported again | DAT-011 |
| Hidden fields | Amount no longer appears in the timeline | The page shows $0 instead of "hidden" | ADM-012 fixed |
| Sharing | Peers cannot open private lists | Sharing rules do not reach lists or search | ADM-004 |
| Reports and access | Reps see only their own totals | Leaderboard shows revenue to a viewer who is shown no deals | BIX-R08 |
| Record counts | | The deal list tells that viewer a total of 114 although no rows are returned | Part of BIX-R08 |
| Audit | User, role and company changes are listed | Rules, fields and pipelines are not. No old or new value | ADM-011 |
| Consent | Server refuses contact without consent | Consent tab fails; consent cannot be added to a lead | DAT-R05, FRT-R01 |
| Privacy requests | Requests are stored | A request from 22 December is still pending | ADM-043 |
| Access end | A password reset ended sessions in about 7 s | A role change took between 1 and 4 minutes in one test, and was not applied after almost 5 in another | ADM-010 fixed |

## Before launch

1. One access rule for lists, search, reports and exports.
2. A merge that checks files and every field.
3. Every setup change recorded with person, time, old and new value.
4. A named owner and deadline for each privacy request.

Not tested: retention, backup and restore, merging leads or deals, and field access inside every export. No penetration test was done.
