# L. Go-live checklist, second run

✅ met, ⚠️ partly, ❌ not met, ❔ not tested.

| Level | Ready? | Decision |
|---|---|---|
| Internal demonstration | ✅ | Yes, in US dollars |
| Supervised sales pilot | ⚠️ | Yes, with the conditions in the [summary](A-executive-summary.md) |
| Unsupervised sales pilot | ❌ | After Phases 0 and 1 |
| First paying small customer | ❌ | After Phases 0 and 1, plus the items below |
| Medium-sized organization | ❌ | After Phase 2 |
| Enterprise customer | ❌ | After Phase 3, with load, recovery and security evidence |
| Multi-country deployment | ❌ | After FIN-002, e-invoicing and Arabic |
| General availability | ❌ | After all of the above and a clean pilot |

## Supervised pilot

- ✅ Reps no longer find each other's records in search
- ✅ Two people cannot overwrite each other's customer
- ✅ New workspaces can lose deals
- ❌ Country tax (FIN-002): keep the pilot to sales without tax
- ❌ Runaway rules (ADM-R01): do not use rules that update the record that starts them
- ❔ One backup restored as proof

## Unsupervised pilot

- ❌ Customer PDF, handover, deal approvals and full-price quotes (DEA-R04, DEA-R03, ADM-038, DAT-R01)
- ❌ Reports that agree (FIN-R01, BIX-R01, BIX-R07, BIX-R09)
- ❌ Consent on a lead (FRT-R01)
- ⚠️ Quote revisions (DEA-005)

## First paying customer

- ✅ Due dates and overdue status (FIN-005)
- ❌ Finance can see customers (FIN-006)
- ❌ Privacy erasure completes (ADM-043)
- ⚠️ Import and export (DAT-010, DAT-011)
- ❔ Real email delivery, support process and a restored backup

## Larger organizations and more countries

- ❌ Sharing rules and wizard rules (ADM-004, ADM-009)
- ⚠️ Setup audit and Arabic (ADM-011, UXD-007)
- ❔ Single sign-on, sandbox, load, failover, an independent security test, and e-invoicing in Egypt, Saudi Arabia and the UAE

## General availability

- ❌ Every P0 and P1 closed with an automated test
- ❔ One paid pilot through a month end with matching figures
- ❔ Human acceptance in English and Arabic
