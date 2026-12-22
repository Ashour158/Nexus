# Competitor comparison: six CRMs

Research date: 2026-12-22. Scores (0-10) are **AI analyst judgement**, not measurements, and no competitor product was hands-on tested.

**Evidence limits.** Only two Microsoft pricing pages could be opened directly. Every other vendor site was blocked by this environment's network rules, so those facts come from search-result summaries of the cited pages. In the JSON, `score_basis` is `sourced` or `unsourced_judgement`; **treat the latter as not verified**. `sourced` means a page supports a stated fact, not that it dictates the number. G2 ratings come from search summaries, vary between G2 pages and reflect self-selected reviewers. No Nexus feature was assessed here; Nexus suggestions rest only on the brief's description of it.

## Score matrix

| Dimension | Zoho | Salesforce | HubSpot | Dynamics 365 | Freshsales | Twenty |
|---|---|---|---|---|---|---|
| onboarding | 7 | 6 | 8 | 5 | 9 | 7* |
| navigation | 6* | 6* | 9* | 6* | 8* | 8* |
| ease of use | 7 | 7 | 9 | 6 | 9 | 8* |
| record management | 8 | 9 | 8 | 8 | 7 | 7 |
| data depth | 8 | 10 | 6 | 9 | 6 | 8 |
| data governance | 8 | 9 | 7 | 9 | 6 | 6 |
| sales process management | 9 | 9† | 8 | 8 | 6 | 3 |
| pipeline management | 8 | 9† | 8 | 8 | 7 | 6 |
| workflow automation | 8 | 10† | 8 | 9 | 7 | 7 |
| marketing | 7 | 7 | 10 | 6 | 7 | 2* |
| customer support | 7 | 8 | 8 | 8 | 8 | 2 |
| product management | 7 | 8 | 7 | 8 | 6 | 3 |
| CPQ | 7 | 8 | 7 | 5 | 5 | 1* |
| quotations | 7 | 7 | 8 | 8 | 6 | 2 |
| financial integration | 8 | 7 | 7 | 9 | 5 | 2 |
| forecasting | 7 | 9† | 7 | 8 | 6 | 3 |
| reporting | 8 | 9 | 8 | 8 | 7 | 6 |
| dashboard customization | 8 | 9 | 8 | 7 | 6 | 6 |
| AI | 8 | 9 | 8 | 9 | 7 | 7 |
| administrative controls | 8 | 10† | 7 | 9 | 6 | 6 |
| role management | 8 | 10 | 7 | 9 | 6 | 7 |
| customization | 9 | 10 | 7 | 9 | 6 | 9 |
| Excel and bulk operations | 8 | 8 | 8 | 9 | 7 | 5 |
| mobile usability | 8 | 8 | 8 | 7 | 7 | 4* |
| enterprise scalability | 7* | 10 | 7 | 9* | 5* | 4* |
| commercial readiness | 9 | 10 | 9 | 9 | 8 | 6 |
| Arabic and regional requirements | 8 | 6 | 3 | 7 | 4 | 5 |
| multi-currency | 8 | 8 | 8 | 8 | 7 | 5 |
| integration ecosystem | 8 | 10 | 9 | 9 | 6 | 6 |
| time to value | 8 | 4 | 8 | 4 | 9 | 7* |
| **Mean, all 30** | **7.73** | **8.33** | **7.67** | **7.77** | **6.63** | **5.27** |
| **Mean, sourced only (count)** | **7.82** (28) | **8.41** (29) | **7.62** (29) | **7.79** (28) | **6.64** (28) | **5.32** (22) |

\* analyst judgement only, no source, not verified. † rests on a Salesforce sheet of about 2023, possibly outdated. Unmarked scores have a source for at least one stated fact; the score itself, and any quality wording, is still judgement. The unweighted mean hides fit: Twenty's low mean reflects missing modules, not poor quality. Per-cell reasons, tiers and sources are in `competitors.json`.

## Scores changed in the second pass

| Vendor | Dimension | Was | Now | Evidence |
|---|---|---|---|---|
| Zoho CRM | data governance | 7 | 8 | Audit logs kept up to three years and per-profile field access; sandbox is Enterprise and above |
| Salesforce Sales Cloud | onboarding | 5 | 6 | G2 ease of setup about 7.8/10 |
| Salesforce Sales Cloud | ease of use | 6 | 7 | G2 ease of use about 8.1/10 |
| Salesforce Sales Cloud | multi-currency | 9 | 8 | Dated rates apply to opportunities only, not price books or forecasts |
| HubSpot CRM | onboarding | 9 | 8 | G2 ease of setup about 8.4/10; paid onboarding fee on Professional and Enterprise |
| HubSpot CRM | time to value | 9 | 8 | G2 shows about 2 months to implement and 11 to ROI |
| HubSpot CRM | sales process management | 7 | 8 | Rules can block stage skipping and backward moves; deal approvals need Enterprise |
| HubSpot CRM | product management | 6 | 7 | Product library with SKUs and recurring billing; tiered pricing needs Revenue Hub; price books available |
| HubSpot CRM | Excel and bulk operations | 7 | 8 | Paid accounts: 512 MB and 1,048,576 rows per file, 10M rows per day |
| Microsoft Dynamics 365 Sales | time to value | 5 | 4 | G2 lists 6 months to implement (only 100 responses) |
| Microsoft Dynamics 365 Sales | dashboard customization | 8 | 7 | Configurable, but a standard dashboard holds up to six components |
| Freshsales | onboarding | 8 | 9 | G2 ease of setup about 8.7/10, highest of those checked |
| Freshsales | ease of use | 8 | 9 | G2 ease of use about 9.0/10, highest of those checked |
| Freshsales | time to value | 8 | 9 | G2 shows about 1 month to implement and 9 to ROI |
| Freshsales | financial integration | 4 | 5 | Xero and QuickBooks apps show invoices in CRM; Xero sync is one-way |
| Freshsales | dashboard customization | 7 | 6 | Custom dashboards limited to 6 analytics widgets, up to 30 minutes delay |
| Twenty CRM | sales process management | 4 | 3 | Custom fields cannot be made required; docs suggest workflows as a workaround |
| Twenty CRM | Excel and bulk operations | 6 | 5 | CSV import capped at 10,000 records per file, export at 20,000; API for more |
| Twenty CRM | Arabic and regional requirements | 4 | 5 | Official release 2.40.0 mirrors the interface for Arabic and Hebrew; no regional e-invoicing found |

## List prices (USD per user per month unless stated)

| Product | Prices | Basis |
|---|---|---|
| Zoho CRM | Free (3 users); Standard $14; Professional $23; Enterprise $40; Ultimate $52 (monthly billing: $20 / $35 / $50 / $65) | Annual billing; third-party listing checked Nov 2026 [1] |
| Salesforce Sales | Starter $25; Pro Suite $100; Enterprise $175; Unlimited $350; Agentforce 1 Sales $550 | Official page via search; undated. Some regional pages use the names Core, Advanced and Max [14] |
| Salesforce Revenue Management | Growth $150; Advanced $200, **on top of** Sales | Official, annual billing, undated [15][16] |
| HubSpot Sales Hub | Starter $7-15 (sources conflict); Professional $90 annual / $100 monthly + $1,500 onboarding; Enterprise $150 + $3,500 onboarding | Official pages via search, undated [25] |
| HubSpot Revenue Hub (CPQ) | Professional $85 (also shown as $95); Enterprise $140 | Official via search [26][27] |
| HubSpot Marketing Hub | Professional about $800/month ($890-900 also seen) | Official via search [31] |
| Dynamics 365 Sales | Professional $65; Enterprise $105; Premium $150; Relationship Sales on quote (10-seat minimum) | **Page fetched 2026-12-22**, billed yearly [34] |
| Freshsales | Growth $9; Pro $39; Enterprise $59 (monthly billing: $11 / $47 / $71); branded documents (CPQ) $19; Freddy Agent $49 per 100 sessions | Official via search. Free plan status conflicts between sources [43][44] |
| Twenty | Cloud Pro $9; Organization $39; self-hosted free tier; self-hosted Organization needs a key | Official via search, billed yearly. Some aggregators show $19 for Organization [51][52] |

**Illustration (list price arithmetic):** 20 users needing full CPQ cost about $6,500/month on Salesforce Enterprise + Revenue Growth ($175 + $150), against $460/month on Zoho Professional and $800/month on Zoho Enterprise. The feature sets are not equivalent.

## Where notable capabilities sit

| Capability | Core | Higher paid tier | Extra product | External |
|---|---|---|---|---|
| CPQ | - | Zoho (Professional+) [2][3] | Salesforce Revenue Management [16]; HubSpot Revenue Hub [26]; Freshsales documents add-on [43] | Dynamics (no native configurator found); Twenty |
| Quote to invoice records | Dynamics [35] | Zoho [2] | HubSpot, Salesforce billing, Freshsales | Twenty (hands off to an external tool [114]) |
| Stage enforcement | Dynamics process flows [100] | Zoho Blueprint [6]; HubSpot pipeline rules [89] | - | - |
| Sandbox | - | Zoho Enterprise [2]; HubSpot Enterprise [28]; Salesforce by edition [22] (possibly outdated); Freshsales Enterprise [43] | - | - |
| AI agents | Twenty [58] | Zoho Enterprise [5]; Dynamics Enterprise, plus credits [34]; Salesforce top bundle [14] | Freddy Agent sessions [43] | - |
| KSA e-invoicing | - | - | Zoho Books [8]; Dynamics Finance [36] | Salesforce, HubSpot, Freshsales, Twenty (no native option found) |
| Egypt ETA | - | - | Dynamics Finance [36] | Zoho (reported unsupported, undated [11]); others not found |
| UAE e-invoicing | - | - | Dynamics Finance through EDICOM [36]; Zoho Books claims readiness, accreditation unconfirmed | Others not found |

## Regional deadlines that shape the market

- **UAE:** mandatory from 1 January 2027 for businesses above AED 50m revenue (ten days after this report), smaller businesses 1 July 2027, government 1 October 2027. It uses accredited service providers [60][61]. Sources conflict on the provider-appointment deadline.
- **KSA:** wave 24 (above SAR 375,000) was due by 30 June 2026 [63]. Wave 25 lowers the threshold to SAR 187,500, with integration from 1 February 2027 [62].
- **Egypt:** B2B e-invoicing is already mandatory for VAT-registered businesses [64].
- **Hosting:** Zoho has KSA and UAE data centres [9][10]. Salesforce offers UAE and announced KSA (go-live not confirmed) [20][21]. HubSpot has none in the region and no immediate plans [30]. Dynamics, Freshsales and Twenty: not verified.
- **Implication:** claiming regional compliance without working submission, sandbox evidence and an accredited UAE partner would be a commercial risk. "Ambition" should not be sold as a feature.

## What Nexus should adopt, and where it could differentiate

### Zoho CRM

Adopt:
- Blueprint-style mandatory transitions with required fields per stage
- Locking records while an approval is pending
- Published import limits per plan, with XLSX parity

Differentiate:
- One native quote-approval-invoice-tax flow; Zoho needs CRM plus Books
- Egypt ETA support, reported missing in Zoho Books (reconfirm first)
- Stackable, explainable price rules: Zoho applies only the first match and only on the default Quotes module

### Salesforce Sales Cloud

Adopt:
- Forecast roll-ups with splits, adjustments and pipeline inspection
- Permission sets, sharing model and sandbox-to-production promotion
- Setup audit trail visible to customers

Differentiate:
- CPQ included rather than $150-200 per user extra
- Arabic on mobile, in PDFs and in search, all documented Salesforce RTL gaps
- Weeks rather than months to go live; target buyers shut out of legacy CPQ

### HubSpot CRM

Adopt:
- Guided set-up checklist, sample data and plain-language empty states
- Unified record timeline
- Quote experience with e-signature, and AI that drafts but never approves

Differentiate:
- Arabic-first interface and regional hosting, both absent at HubSpot
- Multi-step approvals and custom objects without Enterprise pricing
- No mandatory onboarding fee

### Microsoft Dynamics 365 Sales

Adopt:
- Excel round-trip editing
- Price locking on orders and invoices
- Clear quote to order to invoice lineage; column-level security

Differentiate:
- Tax-compliant invoicing without buying an ERP
- Native configurator, not found in Dynamics
- Simple all-in price without metered AI credits

### Freshsales

Adopt:
- Fast trial-to-first-deal path and transparent pricing
- Per-role daily import limits
- Tight sales-to-ticket context

Differentiate:
- Real CPQ and margin approvals rather than document generation
- Audit logs and field permissions in every paid plan
- MENA tax compliance

### Twenty CRM

Adopt:
- Command menu, saved views and fast table editing
- Permission-aware AI and an MCP server
- Unlimited custom objects; typed app framework

Differentiate:
- Packaged sales, CPQ, invoicing and tickets that Twenty users must build
- Vendor-backed enterprise support and compliance
- Quota forecasting and process enforcement

## Overall reading

1. The credible wedge is a **single MENA quote-to-tax-invoice flow with approvals**. None of the six was found to offer it inside the CRM product alone, but Odoo comes close outside this set.
2. Zoho is the most dangerous rival: low price, native CPQ, KSA/UAE hosting and ZATCA through Books.
3. Odoo is a further regional rival: see the note below.
4. Forecasting, governance, import and mobile are entry requirements, not differentiators.
5. In Gartner's 2026 CRM Sales Platforms report, Salesforce and Microsoft are Leaders, and Zoho and HubSpot are Challengers [59].

## Odoo: MENA localisation note (not scored)

- **KSA:** official Saudi localisation with ZATCA e-invoicing [65].
- **Egypt:** official ETA e-invoicing modules. Signing needs a USB key connected through a Windows virtual IoT box, and products need GS1 or EGS codes [126].
- **UAE:** official localisation covers VAT and corporate tax reports and Arabic as a second invoice language. The page seen does not document native e-invoicing; third-party apps fill the gap [127].
- **Meaning for Nexus:** Odoo is the main rival to a combined CRM-and-tax-invoice pitch, particularly in Egypt and KSA. Its interface RTL quality was not checked.

## Open items (not verified)

- Full RTL quality in the Zoho CRM and Freshsales web interfaces; Dynamics Sales standard forms and mobile RTL.
- Salesforce KSA hosting go-live; AppExchange ZATCA/ETA apps.
- Zoho's UAE accredited-provider status and current Egypt position.
- Navigation for all six vendors: no published navigation rating found.
- Twenty: usability, marketing, CPQ, mobile app and scalability. Absence from the docs seen is not proof of absence.
- Enterprise scalability for Zoho, Dynamics and Freshsales: a Gartner position was not accepted as proof.
- Current Zoho per-edition limits; several official tables seen were old.

## Sources

Accessed 2026-12-22 through search results unless marked FETCHED.

1. Zoho CRM price listing, checked Nov 2026 (third party): https://markaicode.com/pricing/zoho-crm-pricing/
2. Zoho edition and role guide (official, recent): https://help.zoho.com/portal/en/kb/crm/getting-started/articles/choose-your-path-edition-and-role-guide
3. Zoho CPQ: how it works (official): https://help.zoho.com/portal/en/kb/crm/cpq/articles/how-it-works
4. Zoho edition feature comparison (official; snapshot may be dated): https://www.zoho.com/crm/complete-feature-list.html
5. Zoho Enterprise pricing page (Zia Agents): https://www.zoho.com/crm/zohocrm-pricing-enterprise.html
6. Zoho Blueprint overview (official): https://help.zoho.com/portal/en/kb/crm/process-management/blueprint/articles/blueprint-an-overview
7. Zoho CRM module import guide (official): https://help.zoho.com/portal/en/kb/crm/data-administration/import-data/articles/import-data-into-a-crm-module
8. Zoho Books KSA e-invoicing (official): https://www.zoho.com/sa/books/e-invoicing/
9. Zoho hosted in Saudi Arabia (official): https://www.zoho.com/en-sa/hosted-in-saudi-arabia.html
10. Zoho UAE data centres, Jan 2026 (official group site): https://www.manageengine.com/news/zohocorporation-opens-datacentres-in-uae.html
11. Zoho community: Egypt e-invoice not supported (undated): https://help.zoho.com/portal/en/community/topic/e-invoice
12. Zoho CRM webform RTL thread (community): https://help.zoho.com/portal/ja/community/topic/rtl-support-for-webforms-in-zoho-crm
13. Zoho CRM translation languages (official): https://help.zoho.com/portal/en/kb/crm/customize-crm-account/translations/articles/languages-supported-in-zoho-crm
14. Salesforce Sales pricing (official): https://www.salesforce.com/sales/pricing/
15. Salesforce Sales add-on pricing (official): https://www.salesforce.com/sales/pricing/add-ons/
16. Salesforce Revenue Lifecycle Management pricing (official): https://www.salesforce.com/sales/revenue-lifecycle-management/pricing/
17. Salesforce CPQ end of sale (official): https://www.salesforce.com/sales/cpq/end-of-life/
18. Salesforce RTL support and exceptions (official): https://help.salesforce.com/s/articleView?id=xcloud.faq_getstart_rtl.htm&type=5
19. Salesforce RTL search limitations (official): https://help.salesforce.com/apex/HTViewHelpDoc?id=sf.search_rtl_limitations.htm&language=en_us
20. Salesforce Hyperforce UAE (official): https://www.salesforce.com/eu/products/hyperforce-uae/
21. Salesforce press release: Hyperforce KSA plan, Feb 2025: https://www.salesforce.com/news/?p=84594
22. Sales Cloud edition comparison PDF (official, about 2023: POSSIBLY OUTDATED): https://www.salesforce.com/en-us/wp-content/uploads/sites/4/documents/pricing/DS_SalesCloud_EdCompare.pdf
23. Salesforce import tool choice/limits (official): https://help.salesforce.com/s/articleView?id=xcloud.import_which_data_import_tool.htm&type=5
24. Agentforce in Arabic, Nov 2025 (press): https://www.mitsloanme.com/?p=13120
25. HubSpot Sales Hub pricing (official): https://www.hubspot.com/pricing/sales
26. HubSpot Revenue Hub pricing (official): https://www.hubspot.com/pricing/revenue
27. HubSpot blog: Revenue Hub 2026 tiers: https://blog.hubspot.com/sales/hubspot-commerce-hub-pricing
28. HubSpot Products and Services Catalog (official limits): https://legal.hubspot.com/hubspot-product-and-services-catalog/products
29. HubSpot language offerings (official): https://knowledge.hubspot.com/help-and-resources/hubspot-language-offerings
30. HubSpot data centres (official): https://www.hubspot.com/data-centers
31. HubSpot Marketing Hub pricing (official): https://www.hubspot.com/pricing/marketing-plus
32. HubSpot Smart CRM pricing (official): https://www.hubspot.com/pricing/smart-crm
33. HubSpot community: RTL in CRM (old): https://community.hubspot.com/t5/CRM/Right-to-Left-Capabilities/m-p/686043
34. Dynamics 365 Sales pricing (official, FETCHED 2026-12-22): https://www.microsoft.com/en-us/dynamics-365/products/sales/pricing
35. D365 quote/order/invoice (official): https://learn.microsoft.com/en-us/dynamics365/sales/sales-transactions
36. D365 Finance e-invoicing coverage (official): https://learn.microsoft.com/en-us/dynamics365/finance/localizations/global/e-invoicing-coverage
37. D365 premium forecasting (official): https://learn.microsoft.com/en-us/dynamics365/sales/configure-premium-forecasting
38. D365 Sales licences/features (official): https://learn.microsoft.com/en-us/dynamics365/sales/buy-dynamics-365-sales
39. Model-driven custom page RTL (official): https://learn.microsoft.com/en-us/power-apps/maker/model-driven-apps/custom-page-localize
40. Copilot chat languages/regions (official): https://learn.microsoft.com/en-us/power-apps/maker/model-driven-apps/add-ai-copilot
41. D365 Sales region and language FAQ (official): https://learn.microsoft.com/en-ca/dynamics365/sales/faq-region-language
42. Third-party ZATCA connector, Microsoft marketplace: https://marketplace.microsoft.com/product/web-apps/dynamicscentersoftwaresolutionsllc.zatca-e-invoicing-compliance-for-dynamics-365
43. Freshsales pricing (official): https://www.freshworks.com/crm/pricing/
44. Freshworks price list PDF (official): https://dam.freshworks.com/m/4bf615e1eea87a7/original/Freshworks-Price-List.pdf
45. Freshsales CPQ (official): https://freshworks.com/crm/features/cpq
46. Freshsales multi-currency (official): https://www.freshworks.com/crm/product-updates/multi-currency-blog/
47. Freshsales interface languages (official): https://support.freshsales.io/support/solutions/articles/226716-multi-language-support
48. Freshsales CSV/XLSX import (official): https://crmsupport.freshworks.com/support/solutions/articles/50000002586-how-to-import-records-contacts-accounts-deals-from-a-csv-xlsx-file-
49. Freshdesk and CRM (official): https://www.freshworks.com/helpdesk/software/crm/
50. Freshsales mobile languages (official): https://crmsupport.freshworks.com/support/solutions/articles/50000002484-how-to-change-the-language-on-the-mobile-app-
51. Twenty pricing (official): https://twenty.com/pricing
52. Twenty pricing plans doc (official): https://docs.twenty.com/user-guide/billing/capabilities/pricing-plans
53. Twenty key features (official): https://docs.twenty.com/getting-started/key-features
54. Twenty releases (official; latest entry seen 2.52.0, 2026-10-27): https://twenty.com/releases
55. NOT USED AS EVIDENCE (third-party mirror): Twenty PR 25854: https://github.com/sudoevans/twenty/pull/498
56. NOT USED AS EVIDENCE (third-party app): billing documents for Twenty: https://github.com/exceev-technology/twenty-app-billing-documents/pull/17
57. Twenty apps (official): https://twenty.com/apps
58. Twenty AI concepts (official): https://docs.twenty.com/getting-started/core-concepts/ai
59. CX Today: Gartner MQ CRM Sales Platforms 2026: https://www.cxtoday.com/crm/gartner-magic-quadrant-crm-sales-platforms-2026/
60. KPMG: UAE phased e-invoicing from 1 Jan 2027 (Jul 2026): https://kpmg.com/us/en/taxnewsflash/news/2026/07/tnf-uae-phased-implementation-of-e-invoicing-beginning-january-1-2027.html
61. Sovos: UAE milestones: https://sovos.com/regulatory-updates/vat/uae-mandatory-e-invoicing-deadlines-announced/
62. EY: ZATCA wave 25 (Aug 2026): https://www.ey.com/en_gl/technical/tax-alerts/saudi-arabia-announces-25th-wave-of-phase-2-e-invoicing-integration
63. ZATCA wave 24 notice (official): https://zatca.gov.sa/en/Pages/news-1426.aspx
64. Avalara: Egypt e-invoicing: https://www.avalara.com/us/en/vatlive/country-guides/africa-and-middle-east/egypt-vat/egyptian-e-invoicing.html
65. Odoo Saudi localisation docs (official): https://www.odoo.com/documentation/19.0/applications/finance/fiscal_localizations/saudi_arabia.html
66. Zoho Desk and Zoho CRM integration (official): https://help.zoho.com/portal/en/kb/desk/integrations-and-marketplace/sales-and-marketing/articles/integrating-zoho-desk-with-zoho-crm
67. Zoho Campaigns and Zoho CRM integration (official): https://help.zoho.com/portal/en/kb/crm/integrations/zoho/zoho-campaigns/articles/zoho-campaigns-crm-integration
68. Zoho CRM custom reports (official): https://www.zoho.com/crm/reports.html
69. Zoho CRM dashboard components (official): https://help.zoho.com/portal/en/kb/crm/analytics-and-dashboards/analytics-dashboards/articles/analytical-components
70. Zoho CRM specifications: mobile and offline (official): https://help.zoho.com/portal/en/kb/crm/crm-reference/introduction-to-zoho-crm/articles/specifications-zoho-crm
71. Zoho Marketplace CRM integrations, 900+ (official): https://www.zoho.com/marketplace/crm/sales-integrations.html
72. Zoho CRM multiple sales pipelines (official): https://help.zoho.com/portal/en/kb/crm/customize-crm-account/pipelines/articles/multiple-sales-pipeline
73. Zoho CRM role-based security (official): https://www.zoho.com/crm/data-security/role-based-security.html
74. Zoho CRM audit logs (official): https://help.zoho.com/portal/en/kb/crm/security-control/audit-log/articles/monitor-audit-log
75. Zoho CRM roles, profiles and field-level security FAQ (official): https://www.zoho.com/crm/resources/tips/field-level-security.html
76. Salesforce duplicate rules (official): https://help.salesforce.com/s/articleView?language=en_US&id=sales.duplicate_rules_overview.htm&type=5
77. Salesforce Enterprise Edition allocations (official): https://help.salesforce.com/s/articleView?language=en_US&id=xcloud.overview_limits_enterprise.htm&type=5
78. Salesforce Security Guide, Summer 26 (official): https://resources.docs.salesforce.com/latest/latest/en-us/sfdc/pdf/salesforce_security_impl_guide.pdf
79. Salesforce Shield (official): https://www.salesforce.com/platform/shield/
80. Salesforce Marketing Cloud pricing (official): https://www.salesforce.com/marketing/pricing/
81. Salesforce service pricing (official, undated): https://www.salesforce.com/products/service-pricing/
82. Salesforce create and manage quotes (official): https://help.salesforce.com/s/articleView?language=en_US&id=sales.quotes_create.htm&type=5
83. Salesforce Lightning dashboard builder (official): https://help.salesforce.com/s/articleView?language=en_US&id=analytics.dashboards_create_lex.htm&type=5
84. Salesforce Lightning reports overview (official): https://help.salesforce.com/s/articleView?language=en_US&id=analytics.rd_reports_overview.htm&type=5
85. Salesforce Lightning App Builder, LWC guide (official): https://developer.salesforce.com/docs/platform/lwc/guide/use-app-builder.html
86. Salesforce CPQ multi-currency and dated rates (official): https://help.salesforce.com/s/articleView?id=000383453&language=en_US&type=1
87. Salesforce AppExchange overview (official): https://appexchange.salesforce.com/mktcollections/curated/whatisappexchange
88. HubSpot deduplicate records (official): https://knowledge.hubspot.com/records/deduplication-of-records
89. HubSpot pipeline rules (official): https://knowledge.hubspot.com/object-settings/set-up-pipeline-rules
90. HubSpot object pipelines (official): https://knowledge.hubspot.com/object-settings/set-up-and-customize-pipelines
91. HubSpot products (official): https://knowledge.hubspot.com/products/create-and-manage-products
92. HubSpot price books API (official): https://developers.hubspot.com/docs/api-reference/latest/revenue/price-books/guide
93. HubSpot custom report builder (official): https://knowledge.hubspot.com/reports/create-reports-with-the-custom-report-builder
94. HubSpot manage dashboards (official): https://knowledge.hubspot.com/dashboards/manage-your-dashboards
95. HubSpot import file limits (official): https://knowledge.hubspot.com/import-and-export/set-up-your-import-file
96. HubSpot mobile app (official): https://www.hubspot.com/products/mobile
97. HubSpot Marketplace app directory (official): https://ecosystem.hubspot.com/marketplace/explore/products?eco_PRODUCT_TYPE=APP
98. Dataverse security concepts (official): https://learn.microsoft.com/en-us/power-platform/admin/wp-security-cds
99. Dataverse auditing (official): https://learn.microsoft.com/en-us/power-platform/admin/manage-dataverse-auditing
100. Business process flows (official): https://learn.microsoft.com/en-us/power-automate/business-process-flows-overview
101. D365 Customer Insights FAQ, pricing (official): https://learn.microsoft.com/en-us/dynamics365/customer-insights/journeys/ci-faq
102. D365 Customer Service pricing (official, FETCHED 2026-12-22): https://www.microsoft.com/en-us/dynamics-365/products/customer-service/pricing
103. Model-driven app dashboards (official): https://learn.microsoft.com/en-us/power-apps/maker/model-driven-apps/create-edit-dashboards
104. Power Platform environments (official): https://learn.microsoft.com/en-us/power-platform/admin/create-environment
105. Open model-driven data in Excel Online (official): https://learn.microsoft.com/en-us/power-apps/user/export-to-excel-online
106. Transaction currency entity (official, on-premises guide): https://learn.microsoft.com/en-us/dynamics365/customerengagement/on-premises/developer/transaction-currency-currency-entity?view=op-9-1
107. Microsoft connector reference (official): https://learn.microsoft.com/en-us/connectors/connector-reference/
108. Freshsales multiple pipelines (official): https://crmsupport.freshworks.com/support/solutions/articles/50000002957-how-to-configure-multiple-deal-pipelines-
109. Freshsales and Freshmarketer journeys (official): https://crmsupport.freshworks.com/support/solutions/articles/50000002620-what-is-the-difference-between-sales-sequence-and-marketing-journeys-
110. Freshsales Xero integration (official): https://crmsupport.freshworks.com/support/solutions/articles/50000002461-how-to-integrate-xero-
111. Freshworks QuickBooks app (official): https://www.freshworks.com/apps/quickbooks_invoice_fsales/
112. Freshsales custom report in Analytics (official): https://crmsupport.freshworks.com/support/solutions/articles/50000009890-how-to-create-a-custom-report-in-analytics
113. Freshsales team dashboards (official): https://crmsupport.freshworks.com/support/solutions/articles/50000014430-create-team-dashboards?cloud=freshsales%3Fcloud%3Dfreshsales_suite
114. Twenty: generate a quote or invoice (official): https://docs.twenty.com/user-guide/workflows/how-tos/connect-to-other-tools/generate-quote-or-invoice-from-twenty
115. Twenty data model overview (official): https://docs.twenty.com/user-guide/data-model/overview
116. Twenty create custom objects (official): https://docs.twenty.com/user-guide/data-model/how-tos/create-custom-objects
117. Twenty data model FAQ (official): https://docs.twenty.com/user-guide/data-model/how-tos/data-model-faq
118. Twenty data migration limits (official): https://docs.twenty.com/user-guide/data-migration/overview
119. Twenty fields (official): https://docs.twenty.com/user-guide/data-model/capabilities/fields
120. G2: HubSpot Sales Hub vs Salesforce, usability ratings (undated snapshot, seen Dec 2026): https://g2.com/compare/hubspot-sales-hub-vs-salesforce-crm
121. G2: Agentforce Sales vs HubSpot Sales Hub, implementation time (2026): https://www.g2.com/compare/agentforce-sales-formerly-salesforce-sales-cloud-vs-hubspot-sales-hub
122. G2: Freshsales vs Zoho CRM (undated snapshot, seen Dec 2026): https://www.g2.com/compare/freshsales-vs-zoho-crm
123. G2: Zoho CRM reviews, implementation time (2026): https://www.g2.com/products/zoho-crm/reviews
124. G2: Freshsales vs Zoho CRM Plus, implementation time (2026): https://www.g2.com/compare/freshsales-vs-zoho-crm-plus-2018-12-06
125. G2: Sugar Sell vs Dynamics 365 Sales (undated snapshot, seen Dec 2026): https://www.g2.com/compare/sugarcrm-vs-microsoft-dynamics-365-for-sales-formerly-dynamics-crm
126. Odoo 19 Egypt localisation (official): https://www.odoo.com/documentation/19.0/applications/finance/fiscal_localizations/egypt.html
127. Odoo 19 UAE localisation (official): https://www.odoo.com/documentation/19.0/applications/finance/fiscal_localizations/united_arab_emirates.html
