# F. Financial reconciliation

All 77 checks are in [F-financial-reconciliation.xlsx](https://github.com/Ashour158/Nexus/blob/9a85db2ef2f4659301a6f9d866c36157ecd991cd/docs/audit-2026-12-22/F-financial-reconciliation.xlsx) and `.csv`. Dashboard checks are on the second sheet. Checks ran on build `f810dcda`; the five in "Rechecked" were repeated on `07280b37`.

## Main test: 10 units at $1,000, 25% off, 10% tax

| Surface | Gross | Discount | Net | Tax | Total |
|---|---:|---:|---:|---:|---:|
| Expected | 10,000 | 2,500 | 7,500 | 750 | 8,250 |
| Deal | not shown | 25% on the line | 7,500 | not shown | not shown |
| Quote | 10,000 | 2,500 | line total 7,500 | 750 | 8,250 |
| Approval request | 10,000 | 2,500 | not shown | **not shown** | 8,250 |
| Customer page and quote PDF | 10,000 | 2,500 | line total 7,500 | 750 | 8,250 |
| Order | 10,000 | 2,500 | 7,500 | 750 | 8,250 |
| Invoice and invoice PDF | 10,000 | 2,500 | 7,500 (line total on the PDF) | 750 | 8,250 |
| Payments of 3,000 and 5,250 | | | | | Balance 0 |
| Commission at 5%, on a separate $7,500 deal | | | 375, correct | | |

**This passes, with one warning.** It does not prove that the tax setting works. Nexus uses 10% when nothing is configured, so the right answer appears either way.

Four reports did not show the sale: the monthly invoice report failed, the sales report was empty, the executive dashboard opened on Kuwaiti dinars with 0, and the commission report had no rows.

## Rechecked on the current build

| Case | Expected | Actual | Issue |
|---|---:|---:|---|
| US customer, no tax configured, $950 net | 0, or a request to set up tax | 95 | FIN-001 |
| Kuwait at 5%, $950 net | 47.50 | 95 | FIN-002 |
| Ten items at 360.75 Egyptian pounds on a dollar quote | Converted or refused | Same numbers in dollars; total 3,769.84 | FIN-003 |
| List price 1,000, no discount asked for | 1,000 | 950 | FIN-004 |
| Proposal stage, dollars and dinars | Kept apart or converted | 1,965,000.13, added one for one | UXD-001 |

## Smaller differences (first build)

- One order's lines add to 2,262.67 while its net is 2,262.66. Its invoice shows a line discount of 6.83 and the order 6.82 (FIN-020).
- Net plus tax gives 3,769.83 on one order whose total says 3,769.84.
- A half-payment invoice shows one blended tax rate, 7.14%, instead of a 10% line and a 0% line (FIN-019).
- Dinars lose their third decimal: 1,000.125 became 1,000.13 (FIN-011).

## Controls that held

Refused: a second order or invoice for the same sale, payment above the balance, negative payment, wrong currency, a repeated receipt reference, changes to an issued invoice, voiding a paid invoice, a discount above 100%, and delivery above the ordered quantity. Orders above the credit limit were held.

## Not tested

Receivables aging over time, refunds, period close, recognised revenue, tax-inclusive prices, price books, documents with three decimals, mixed-currency receivables, e-invoicing and live payments.
