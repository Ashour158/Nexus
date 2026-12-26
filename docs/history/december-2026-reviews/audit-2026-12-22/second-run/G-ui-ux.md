# G. UI and UX assessment, second run

Reviewed by AI agents, without human users. 157 pages were opened as administrator and as sales rep. "Opened" is not the same as "tested".

**No redesign is needed.** The remaining problems are wrong words, empty pages that should say "no access", and unfinished screens.

## Better now

- The Sales dashboard opens in US dollars and keeps dinars separate.
- A session returns after about 100 idle minutes without an error.
- Search finds contacts by email, phone and single name.
- 15 of 21 menu labels and most daily pages are in Arabic.
- Customer pages survive a save.

## Still to fix

| Problem | Issue |
|---|---|
| The lead Score tab replaces the page with an error | UXD-006, FRT-009 |
| Full-name contact search finds only the company | UXD-004 |
| New lead, deal and quote forms and settings are mostly English in Arabic mode | UXD-007 |
| Zero is shown where the user has no access | BIX-R07 |
| Shortened ids instead of names on invoices and the leaderboard | FIN-010 |
| A hidden deal amount is shown as $0 | ADM-012 follow-up |
| No warning before leaving an unsaved form | UXD-018 |
| The board pushes the page sideways below about 1,300 pixels | UXD-R03 |
| Long numbers such as "drop 28.099999999999994%" | UXD-R05 |
| Role checkboxes without labels | UXD-025 |

## Screenshots

- [Kuwait quote with no tax](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/second-run/evidence/kuwait-no-tax.png), FIN-002, newest build
- [Contact upload fails](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/second-run/evidence/contact-upload-fails.png), DAT-R02, newest build
- [Lead converted without consent](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/second-run/evidence/lead-converted-without-consent.png), FRT-R01, newest build
- [CEO sees zero wins and losses](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/second-run/evidence/ceo-win-loss-zero.png), BIX-R07, `af48595a`
- [Billed report without milestone invoices](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/second-run/evidence/billed-report.png), FIN-R01, `af48595a`

## Speed

15 pages, 5 visits each, on the newest build: 75 of 75 loads worked. Main content appeared in 0.4 to 1.7 s (median by page). The slowest single visit was 2.9 s. The network became quiet after 1.3 to 4.4 s. This was a shared test machine, not a load test.

## Common tasks, scripted

| Task | Clicks | Seconds | First audit |
|---|---:|---:|---|
| Create a lead | 8 | 9.8 | 8 clicks, 7.6 s |
| Log a call | 8 | 6.9 | 8, 7.5 s |
| Create a deal | 12 | 9.0 | 12, 10.2 s |
| Find a customer | 1 | 2.3 | 1, 4.2 s |
| Draft a quote | 12 | 17.9 | 13, 19.1 s |

## Improvement order

1. "No access" instead of zero, names instead of ids, and the Score tab.
2. Arabic forms, then settings.
3. One Reports home and one automation home.
4. Tests with real salespeople in Arabic and English.

Not tested: Safari, Firefox, screen readers, real devices and dark mode.
