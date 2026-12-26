# Score, final answers and decision

## Score: 46 out of 100

The points are AI reviewer judgement based on the evidence listed. **A score never overrides an open critical defect**, and eight are fully open.

| Category | Weight | Score | Evidence | Confidence |
|---|---:|---:|---|---|
| Core CRM and sales lifecycle | 15 | 8.5 | Lead to won deal works. History is lost on conversion (FRT-004), losing a deal fails in older workspaces (BIX-002), and new pipelines cannot be won (ADM-033) | High |
| Business logic and wiring | 15 | 6.0 | USD sale agrees end to end. Tickets, renewals, campaigns and approvals do not connect (MCS-006, ADM-038) | High |
| Data integrity and governance | 12 | 4.5 | Merge, overwrite and upload defects (DAT-001 to 003), no setup audit (ADM-011). Deal conflict check and consent work | High |
| Usability and experience | 10 | 6.0 | Clean and quick for daily pages, good on a phone. Page crash after a save, raw ids, English content in Arabic mode | Medium |
| Finance, CPQ and quote-to-cash | 10 | 4.0 | Arithmetic and payments correct. Tax, currency and hidden discount wrong (FIN-001 to 004) | High |
| Reporting and dashboards | 10 | 4.5 | Forecast and Analytics correct. 33 of 77 dashboard and report checks failed on the first build | High |
| Workflow and automation | 8 | 3.5 | Simple automation and lead assignment run. Wizard, escalation and deal approvals do not (ADM-009, 036, 038) | High |
| Roles and administration | 5 | 2.5 | Role refusals work, custom role enforced. Sharing, audit and invitations do not (ADM-004, 011, 013) | High |
| Marketing and customer success | 5 | 2.0 | Consent and ticket rules good. Segments unused by campaigns, health constant, no renewals (MCS-005 to 007) | Medium |
| AI and decision support | 5 | 2.0 | Honest wording. Missed risk in 3 of 8 deal tests, and wrong or stale in 3 more (BIX-007) | Medium |
| Reliability and readiness | 5 | 2.5 | Median page load 2.1 to 2.6 s in one visit each. Idle sessions fail first load (UXD-005). No load, recovery or failover test | Low |
| **Total** | **100** | **46.0** | | |

### Not tested, and not counted as passing

- Real email, WhatsApp or calling, live payments, e-invoicing and e-signature.
- Load, backup, recovery, upgrade rollback and failover.
- Price books, bundles, quote expiry, contract renewal to a deal, refunds, aging over time and period close.
- Journeys, active cadences, sandbox, Blueprint and custom modules.
- Real session expiry, Safari, Firefox, screen readers and native mobile apps.
- 115 issues have no live check on the current build. See the [register](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/C-issue-register.xlsx).

## The 20 final questions

1. **Is Nexus a genuinely usable CRM today?** Partly. It is usable for leads, deals, calls and tasks in one currency. It is not safe for quoting across countries.
2. **Can a real sales team operate successfully using it?** A small supervised team can. An unsupervised team would hit wrong quotes, lost lead history and failed task handover.
3. **Can a sales manager trust its pipeline?** The Deals list, Forecast and main Analytics page, yes. Pipeline Analytics and the sales funnel, no.
4. **Can the CEO trust its dashboards?** No. Two open in the wrong currency. Of 12 plain questions, 3 were answered well.
5. **Can Finance trust its commercial calculations?** Sums and balances, yes. Tax, currency and automatic discounts, no.
6. **Can administrators govern the organization effectively?** No. Changes are not recorded in a usable way, and several settings do nothing.
7. **Does the platform enforce the business process?** For quotes and issued invoices, mostly. For deals, no: $50,000 and $60,000 deals closed without the approval that was set up.
8. **Does it reduce manual work or add to it?** Both. Call logging and lead conversion save effort. Products are typed twice, lead history is lost and quotes are rebuilt to change them.
9. **Does it provide meaningful intelligence?** Little. Deal health did not flag a single-contact $200,000 deal, a below-cost deal or three urgent tickets.
10. **Is it one product or a set of modules?** Sales to invoice feels like one product. Service, marketing, documents and administration feel separate.
11. **Which capabilities are mature?** Deal editing, invoice and payment controls, quote approvals, consent checks, ownership transfer, deal conflict protection, Forecast.
12. **Which are superficial?** Account health, competitors on deals, kits and vendors, the user detail page, Arabic mode and the system status page.
13. **What should be hidden for now?** Workflow Rules wizard, escalation rules, deal approval processes, scoring rules, customer merge, lead and deal document tabs, public deal rooms, Pipeline Analytics, sales funnel, Kuwaiti dinar, Arabic switch, label translations and second erasure page.
14. **What is unnecessarily complicated?** Approval rules in four places, several automation screens, five reporting areas, a 39-field customer form, and changing a quote.
15. **What is missing?** Quote revisions, an exchange-rate screen, price books in the interface, aging reports, refunds, renewals for customer success, invitation management, recurring tasks and a password reset link.
16. **What could make a customer cancel in the first month?** A wrong tax line on a sent quote, a hidden discount found by Finance, a lost edit, or dashboards that disagree.
17. **What could block a move from Zoho or Salesforce?** Import takes five customer fields, exports cannot be edited and re-imported, custom fields cannot be imported, and there is no parent-company field.
18. **What are the 20 highest-impact improvements?** Listed below.
19. **What is the shortest responsible path to launch?** Close Phase 0, close Phase 1, run one supervised customer in one country and currency, hide unfinished features, then widen.
20. **What would make it world-class?** One dependable flow from quote to approval, local tax and invoice, in Arabic and English, with figures that always agree and a full record of every change.

### The 20 highest-impact improvements

| # | Improvement | Issues |
|---:|---|---|
| 1 | Charge only the configured tax, by country | FIN-001, FIN-002 |
| 2 | Convert or refuse products in another currency | FIN-003 |
| 3 | Make automatic discounts optional and visible | FIN-004 |
| 4 | Keep all history when customers are merged | DAT-001, DAT-021 |
| 5 | Warn before overwriting a colleague's change | DAT-002 |
| 6 | Store and return real files everywhere | DAT-003, DAT-014 |
| 7 | One currency rule for every total | UXD-001, LEAD-001, BIX-004 |
| 8 | One access rule for lists, search and analytics | FRT-001, UXD-002, ADM-004 |
| 9 | Count records, not changes, in old dashboards | BIX-001 |
| 10 | Won and Lost stages in every pipeline | BIX-002, ADM-033 |
| 11 | Quote revisions, with older offers closed on acceptance | DEA-005, DEA-001 |
| 12 | Payment terms, due dates and overdue lists | FIN-005 |
| 13 | Exchange-rate screen with dates and history | FIN-009, FIN-011 |
| 14 | Lead history carried into the deal and customer | FRT-004 |
| 15 | Rules that run, or cannot be saved | ADM-009, ADM-036, ADM-038 |
| 16 | A complete administrator change record | ADM-011 |
| 17 | Working sales and invoice reports | FIN-007, FIN-008, UXD-008 |
| 18 | Full-field import, export and undo | DAT-010, DAT-011, DAT-012, ADM-006 |
| 19 | Tickets and contract dates feeding health and renewals | MCS-005, MCS-006 |
| 20 | Core sales pages in Arabic | UXD-007 |

## Decision

# LIMITED PILOT ONLY

The verified outcome supports a supervised, single-currency pilot for leads, deals and forecasting. Four open defects put wrong money on customer documents and four more damage or misstate records, so quoting and invoicing to real customers must wait. Codex reached the same conclusion, pilot only, in its separate check of this release.
