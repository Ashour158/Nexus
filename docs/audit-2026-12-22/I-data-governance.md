# I. Data governance assessment

**Overall: not ready.** Good rules exist, but customers can lose data without being told, and nobody can show who changed a setting.

| Area | What works | What fails | Issues |
|---|---|---|---|
| Required information | Forms and server both enforce required fields | A new required field froze all existing leads; a name-only lead is accepted | ADM-005 |
| Validation | Custom validation rules work on create and edit | Currency "ZZZ" is accepted; a contract may end before it starts | DAT-015, FIN-015 |
| Ownership | Transfer moved 18 records correctly; managers can reassign | Bulk reassignment fails; leads could be created without an owner (first build) | DAT-005, ADM-007, UXD-016 |
| Permissions | Peers cannot open each other's records from lists; custom roles enforced | Search and Pipeline Analytics show data outside the user's scope; hidden amounts appear in the timeline; sharing rules do not reach lists | FRT-001, UXD-002, ADM-012, ADM-004 |
| Data quality | Import shows row errors and a rejected-row file | Customer page crashes after save; cleared fields come back; import undo does not restore values | DAT-004, DAT-019, DAT-012 |
| Duplicates | Phone and contact email checked; lead email check is fixed | Customers created twice with the same name or VAT number without warning; the scan never runs | DAT-009, DAT-008 |
| Merging | CRM records move | Quotes, invoices, contracts and tickets stay behind; the losing record's values are dropped | DAT-001, DAT-021 |
| Editing together | Deals refuse an outdated save | Customers and contacts are overwritten silently | DAT-002 |
| Archive and restore | Archived leads can now be restored | Deals cannot be deleted; other record types are missing from the bin | DAT-006, DAT-007 |
| Numbering | Quotes, orders and invoices numbered | New leads get no number despite a rule | ADM-040 |
| Files | Library files now upload and can be linked | Lead files keep only the name; linked files missing from the customer page | DAT-003, LEAD-003 |
| Audit | Record history shows old and new values | No usable record of setup changes | ADM-011 |
| Financial consistency | Order, invoice and payment agree; issued invoices locked | Tax, currency and hidden discount wrong; credited invoice labelled Paid | FIN-001 to 004, FIN-018 |
| Consent | Server refuses people without consent | Leads page can say "Ready" without recorded consent (first build) | UXD-017 |
| Privacy requests | Data export works | An erasure request was still pending after more than four hours; two pages exist | ADM-043 |
| Access end | Disabling a user now ends access at once | A password reset leaves the old session open for about 9 to 10 minutes | ADM-001 fixed, ADM-010 |

## Policies to set before launch

1. One access rule used by lists, search, reports, exports and history.
2. One version check on every record that people edit.
3. No merge without a check that every linked record moved.
4. Every setup change recorded with person, time, old value and new value.
5. A named owner and a deadline for each privacy request.

## Not tested

Retention rules, duplicate rules by field, backup and restore, merging contacts, leads or deals, exports of contracts, field access inside exports for every role, and moving a leaver's quotes and approvals. No penetration testing was done.
