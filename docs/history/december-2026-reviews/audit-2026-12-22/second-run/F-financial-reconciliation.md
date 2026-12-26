# F. Financial reconciliation, second run

[Excel](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/second-run/F-financial-reconciliation.xlsx), [financial checks](F-financial-reconciliation.csv), [dashboard checks](F-dashboard-checks.csv). Checks ran on `af48595a`. The cases in "Repeated" were run again on `1a1328c7`.

- **Financial checks:** 141. 124 match, 15 do not, 2 values were not shown.
- **Dashboard and report checks:** 77. 49 match, 18 do not, 10 unverified. First audit: 35, 33 and 9.

## Main result

Ten orders and thirteen invoices were followed from quote to balance. Lines, discounts, totals and payments agree. The exception is a Saudi customer whose tax is missing: $7,000 on the draft invoice, where $7,700 was expected.

## Repeated on the newest build

| Case | Expected | Actual | Issue |
|---|---:|---:|---|
| Kuwait customer, 5% set, $1,000 | 50 | 0 | FIN-002 |
| Saudi Arabia customer, 10% set, $1,000 | 100 | 0 | FIN-002 |
| Customer record holding the code KW, $1,000 | 50 | 50 | Correct |
| US customer, no tax set, $1,000 | 0 | 0, with a warning | FIN-001 fixed |
| Billed report, USD | 41,764.40 | 37,635.50 | FIN-R01 |
| Won revenue in the report data | 244,000 for 12 deals | 300,500 for 15 | BIX-R01 |
| Funnel, Proposal stage | USD 2,360,198.47 and KWD 2,000.255 | the same | BIX-R04 fixed |
| Accepted quote of 8,000 on a 20,000 deal | 8,000 | 8,000 | DEA-010 fixed (checked just before or during the update) |

The billed-report expectation is a hand total from `af48595a`; the report returned the same figure on the newest build.

## Other differences

- A half-payment invoice shows one blended tax rate of 7.14% instead of 10% and 0%.
- A fully credited invoice still says Paid.
- An order that was 40% delivered was invoiced in full, with no choice.
- The commission report shows no rows for three statements worth $1,125.

## Not tested

Refunds, aging buckets, period close, tax-inclusive prices, withholding, bundles, expired quotes, commission payout, e-invoicing and live payments.
