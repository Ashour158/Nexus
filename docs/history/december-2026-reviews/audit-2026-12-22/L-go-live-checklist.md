# L. Go-live checklist

Status on build `07280b37`. ✅ met, ⚠️ partly, ❌ not met, ❔ not tested.

| Level | Ready? | Decision |
|---|---|---|
| Internal demonstration | ✅ | Yes, US dollars, prepared data, avoid pages listed below |
| Supervised sales pilot | ⚠️ | Yes, for leads, deals and forecast. No real quotes or invoices yet |
| Unsupervised sales pilot | ❌ | After Phase 0 and Phase 1 |
| First paying small customer | ❌ | After Phase 0 and 1, with the Phase 2 items named below |
| Medium-sized organization | ❌ | After Phase 2 |
| Enterprise customer | ❌ | After Phase 3, plus load, recovery and security evidence |
| Multi-country deployment | ❌ | After Phase 1 currency and tax work, e-invoicing and Phase 4 Arabic |
| General availability | ❌ | After all of the above and a clean pilot |

## 1. Internal demonstration

- ✅ A sale runs from deal to paid invoice in US dollars
- ✅ Synthetic data only
- ⚠️ Avoid Pipeline Analytics, funnel, sales reports, merge, lead score, Arabic and calendar

## 2. Supervised sales pilot

- ✅ Users, roles and manager hierarchy work; leavers can be disabled
- ✅ New workspaces can lose deals
- ⚠️ First load after a break can fail; "Try again" works
- ❌ Merge and lead file upload must be turned off or forbidden
- ❌ Reps can find each other's records in search. Tell the team first
- ❔ Message backlog reported by Codex must be explained
- ❔ A backup must be restored once as proof

## 3. Unsupervised sales pilot

- ❌ FIN-001 to 004, UXD-001 and DAT-001 to 003 closed
- ❌ Search and analytics respect access (FRT-001, UXD-002)
- ❌ Lead history carries over (FRT-004)
- ❌ Quotes can be revised, and older offers close (DEA-005, DEA-001)
- ❌ Dashboards open in the right currency (LEAD-001)
- ❌ Customer page survives a save (DAT-004)

## 4. First paying small customer

- ❌ Due dates and overdue invoices (FIN-005)
- ❌ Company name and customer name on PDFs (FIN-010, DEA-017)
- ❌ Finance can see customers (FIN-006)
- ❌ Working invoice and sales reports (FIN-007, FIN-008)
- ❌ Invitations and password reset without help (ADM-013, UXD-019)
- ❌ Privacy erasure completes (ADM-043)
- ❔ Real email delivery, support process and a restored backup

## 5. Medium-sized organization

- ❌ Setup audit, sharing rules, bulk reassignment (ADM-011, ADM-004, ADM-007)
- ❌ Full import, export and duplicate control (DAT-008 to 012)
- ❌ Rules that run (ADM-009, ADM-036, ADM-038)
- ❔ Several teams and pipelines over a full month and quarter end

## 6. Enterprise customer

- ❌ Field hiding holds in history (ADM-012)
- ❌ Password reset ends sessions (ADM-010)
- ❔ Single sign-on, sandbox, retention, load, failover and an independent security test

## 7. Multi-country deployment

- ❌ Tax by country, exchange rates, three-decimal currencies (FIN-002, FIN-003, FIN-009, FIN-011)
- ❌ Arabic pages and documents (UXD-007)
- ❔ E-invoicing in Egypt, Saudi Arabia and the UAE, shown in official test systems

## 8. General availability

- ❌ Every P0 and P1 closed with an automated test
- ❔ At least one paid pilot through a month end with matching figures
- ❔ Human acceptance in English and Arabic
- ❔ Support, status page, incident plan and upgrade rollback rehearsed
