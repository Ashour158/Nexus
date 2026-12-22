# H. Competitive gap analysis

Full research, prices, dates and numbered sources: [H-competitor-research.md](H-competitor-research.md).

**Read the scores with care.** All are 0 to 10 and are AI reviewer judgement. Nexus was tested directly. No competitor was tested: their scores rest on public sources, mostly search summaries. 164 of 180 competitor scores have a source for at least one fact.

## Functional depth

| Area | Nexus | Zoho | Salesforce | HubSpot | Dynamics 365 | Freshsales | Twenty | Why Nexus scores this |
|---|---|---|---|---|---|---|---|---|
| Onboarding | **4** | 7 | 6 | 8 | 5 | 9 | 7* | Guided Setup can fail partway (LEAD-002) |
| Navigation | **5** | 6* | 6* | 9* | 6* | 8* | 8* | One thing has several names and pages |
| Ease of use | **6** | 7 | 7 | 9 | 6 | 9 | 8* | Daily pages are quick; page crash after a customer save |
| Record management | **5** | 8 | 9 | 8 | 8 | 7 | 7 | Deals strong; customer edits and merge unsafe |
| Data depth | **6** | 8 | 10 | 6 | 9 | 6 | 8 | Broad records, five import fields |
| Data governance | **3** | 8 | 9 | 7 | 9 | 6 | 6 | Merge, overwrite, audit gaps |
| Sales process management | **5** | 9 | 9† | 8 | 8 | 6 | 3 | Good quote approvals; deal approvals ignored |
| Pipeline management | **6** | 8 | 9† | 8 | 8 | 7 | 6 | Good board; new pipelines cannot be won |
| Workflow automation | **3** | 8 | 10† | 8 | 9 | 7 | 7 | Several builders, some never run |
| Marketing | **3** | 7 | 7 | 10 | 6 | 7 | 2* | Consent good; segments unused, no return figures |
| Customer support | **5** | 7 | 8 | 8 | 8 | 8 | 2 | Ticket rules good; no link to health |
| Product management | **5** | 7 | 8 | 7 | 8 | 6 | 3 | Products yes; bundles and price books not in the interface |
| CPQ | **4** | 7 | 8 | 7 | 5 | 5 | 1* | Arithmetic good; tax, currency, hidden discount |
| Quotations | **5** | 7 | 7 | 8 | 8 | 6 | 2 | Customer page good; no revisions |
| Financial integration | **4** | 8 | 7 | 7 | 9 | 5 | 2 | Quote to invoice in one product; no aging or refunds |
| Forecasting | **6** | 7 | 9† | 7 | 8 | 6 | 3 | Matched raw records |
| Reporting | **4** | 8 | 9 | 8 | 8 | 7 | 6 | Core totals good; several reports fail |
| Dashboard customization | **4** | 8 | 9 | 8 | 7 | 6 | 6 | New widgets fixed; sharing does not work |
| AI | **3** | 8 | 9 | 8 | 9 | 7 | 7 | Honest wording; misses obvious risk |
| Administrative controls | **3** | 8 | 10† | 7 | 9 | 6 | 6 | No setup audit; dead settings |
| Role management | **5** | 8 | 10 | 7 | 9 | 6 | 7 | Eight roles and custom roles work; sharing does not |
| Customization | **4** | 9 | 10 | 7 | 9 | 6 | 9 | Fields and renaming partial; modules limited by plan |
| Excel and bulk operations | **4** | 8 | 8 | 8 | 9 | 7 | 5 | Row errors good; narrow fields, undo fails |
| Mobile usability | **6** | 8 | 8 | 8 | 7 | 7 | 4* | Responsive web only; no native app tested |
| Enterprise scalability | Not tested | 7* | 10 | 7 | 9* | 5* | 4* | Not tested |
| Commercial readiness | **3** | 9 | 10 | 9 | 9 | 8 | 6 | Eight critical defects open |
| Arabic and regional requirements | **3** | 8 | 6 | 3 | 7 | 4 | 5 | Menu only in Arabic; no e-invoice test |
| Multi-currency | **2** | 8 | 8 | 8 | 8 | 7 | 5 | No rate screen; one-for-one totals |
| Integration ecosystem | Not tested | 8 | 10 | 9 | 9 | 6 | 6 | Not tested |
| Time to value | **4** | 8 | 4 | 8 | 4 | 9 | 7* | A sale works fast; setup needs help |
| **Mean** | **4.3** (28 areas) | **7.73** | **8.33** | **7.67** | **7.77** | **6.63** | **5.27** | |

\* No source, judgement only. † Based on an older source.

## Missing against the market

- Required steps and fields when a deal changes stage, as in Zoho Blueprint
- Quote revisions with a comparison
- Dated exchange rates
- Full-field import and an Excel round trip
- A setup audit trail that customers can read
- One activity timeline that survives lead conversion
- Working Arabic pages

## Where Nexus is ahead or could be

| Strength | State today |
|---|---|
| Quote, approval, order and invoice in one product | Real, in US dollars. None of the six was found to offer this with local tax in the CRM alone. Odoo comes close |
| Margin and approval checks inside quoting | Working, not included in many entry plans elsewhere |
| Customer acceptance without a login | Working |
| Regional tax and Arabic | **Ambition only.** Not working or not tested |

## How to stand out

1. One Arabic and English flow from quote to approval, tax and invoice for Egypt, Saudi Arabia and the UAE.
2. Price rules that explain themselves on the quote.
3. Figures that show their rate, date and excluded records. Forecast already does part of this.

## Commercial recommendations

- Do not claim regional tax compliance until submission has been shown in an official test system. UAE e-invoicing starts for businesses above AED 50m on 1 January 2027, and a Saudi wave starts on 1 February 2027 (sources 60 to 62).
- Treat Zoho as the main rival and Odoo as the second, not Salesforce.
- Sell a narrow paid pilot after Phase 1. Do not sell on feature count.
- Name unfinished features as beta, or hide them.
