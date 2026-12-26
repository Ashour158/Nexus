# G. UI and UX assessment

Reviewed by AI agents, without human user tests. Red boxes on the screenshots were added by the testers. Screenshots are from build `f810dcda` with synthetic data; status is for `07280b37`.

**No full redesign is needed.** The look is clean and consistent. The problems are wrong words, wrong defaults, dead controls and unfinished pages.

## Annotated screenshots

| Screenshot | Problem | Issue |
|---|---|---|
| [Dashboard currency](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-dashboard-kwd.png) | Opens on 1,000.13 dinars and hides the much larger dollar pipeline | LEAD-001, still present |
| [Rep sees company totals](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-rep-scope-leak.png) | A rep with two deals sees everyone's pipeline | UXD-002, still present |
| [Sales funnel](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-funnel-zero.png) | Shows zero while the workspace has deals | UXD-008, still present |
| [Sales reports](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-reports-sales.png) | "Nothing in this period" when the service is unavailable | FIN-007, still present |
| [Customer revenue](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-accounts-arr.png) | "Visible ARR" is the customers' own turnover | UXD-009, still present |
| [Search](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-search-contact.png) | Promises contacts and never finds them | UXD-004, still present |
| [Arabic](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-arabic.png) | Menu half translated, content in English | UXD-007, still present |
| [Expired tab](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-newtab-expired.png) | "Could not load your workspace" after a pause | UXD-005, still present |
| [Lead score](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-score-crash.png) | The tab replaces the lead with an error | FRT-009 |
| [Leads list](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-leads-density.png) | About two leads fit on a screen | UXD-024 |
| [Quote filter](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-quotes-ownerid.png) | Asks for an owner's database id | UXD-014 |
| [Read-only contacts](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-ro-contacts.png) | Counts records the user cannot see | UXD-011 |
| [Read-only invoices](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-ro-invoices.png) | A refusal is shown as an outage | UXD-010, partly fixed |
| [System status](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/ux-ANN-status.png) | 22 services without names, all "operational" | UXD-022 |

Not annotated: [customer save crash](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/dataops-save-crash-data.png) (DAT-004), [list-price quote with 5% taken off](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/finance-q-list-cpq.png) (FIN-004), [Kuwait tax](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/finance-kw-tax-repro-cpq.png) (FIN-002), [pound-priced product in dollars](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/finance-portal-qEGP.png) (FIN-003), [invoice PDF with "Issuer not configured"](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/evidence/finance-pdf-invoice-1.png) (FIN-022).

## Navigation and structure

- Give each thing one name. Accounts, Companies and Customers are the same record (UXD-029).
- Merge five reporting areas into one Reports home.
- Merge two territory pages, two duplicate pages and two erasure pages.
- Link the user page from the user list, or remove it (DEA-022).
- Hide Feature Flags, System Map and AI Agents from customers (UXD-023).
- Give every page its own browser title (UXD-031), and put filters in the address so views can be shared.

## Forms

- Warn before leaving with unsaved changes (UXD-018).
- Cut the 39-field customer form to about ten fields, with the rest on request (UXD-034).
- Replace typed ids, field names and JSON with pickers (UXD-014, ADM-018, ADM-026).
- Show each error once, beside its field, in plain words (FRT-020, FIN-021).
- Fill in the only contact as the buyer, and let a rep take a lead in one click (FRT-014).

## Workspace by role

| Role | First screen should show |
|---|---|
| SDR | Lead queue sorted by a score that explains itself, due calls, one-click ownership |
| Sales rep | My day, deals without a next step, quotes waiting. "My day" already does part of this |
| Sales manager | Approvals with line items and margin, team pipeline in base currency, stuck deals |
| CEO | Won, open, forecast, invoiced, collected and overdue on one page that agrees with Finance |
| Finance | Orders to bill, due and overdue invoices, receipts to match |
| Support | Tickets by time left, with a customer summary |
| Customer success | Renewals by date and customers with breached tickets |
| Administrator | Pending invitations, failed rules and recent setup changes |

## Dashboards

- Open in the company currency and say what is left out (LEAD-001).
- Show a dash and the reason when data is missing. Never show zero for an error (FIN-007, FIN-027).
- Let every total open the records behind it.
- Mark dashboards that count events, and offer a one-click change to records (BIX-001).

## Tables and record pages

- Use the Deals table as the pattern for Leads and Orders.
- Show names, never ids, on lists, reports and PDFs (FIN-010, UXD-013).
- Put deals, contacts and next step above profile fields (UXD-034).
- Show call outcome, length and notes in the timeline (FRT-016).

## Arabic and right-to-left

- The layout mirrors correctly.
- Page content is not translated. On the current build, Deals, Quotes, Invoices and Leads had no Arabic letters in their content.
- Dates and mixed text can appear in the wrong order.
- Company search handles Arabic spelling variants well.
- Codex reports that Arabic keyboard navigation passed on narrow screens. We did not test that.

**Recommendation:** label Arabic as beta or hide it. Translate the ten daily sales pages, quote, invoice and customer page first. Have Arabic-speaking salespeople check them.

## Accessibility, phone and speed

- 10 of 16 pages had no fault in an automated scan. A whole lead was created by keyboard. Some checkboxes and row menus have no name (UXD-025).
- 12 pages at phone size and 6 at tablet size did not overflow.
- Median load was 2.1 to 2.6 s from one visit per page. This is not a load test.

## Design improvement plan

1. **With Phase 1:** correct currency default, names instead of ids, honest empty and error states, no crash after save.
2. **With Phase 2:** one word list, one access-denied page, pickers in setup, hidden unfinished pages.
3. **With Phase 3:** role home pages, a shared table pattern, shorter customer page.
4. **With Phase 4:** Arabic, accessibility fixes, then tests with real salespeople in both languages.
