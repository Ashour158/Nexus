# Enterprise acceptance checklist

This checklist consolidates the independent review and the team walkthrough on the previous staging build. It contains 126 distinct checks across four phases. A row records a reported failure and the boundary to retest. Its presence does not certify a pass.

Use synthetic tenants and separate sessions for the two administrators, sales director, manager, rep, finance, support and read-only personas. Repeat ownership and sharing checks with a second rep. Check both the rendered result and the response, refresh after mutations and confirm downstream records under the receiving role. For an unavailable external provider, verify the disabled state without sending live requests.

## Release gates

- Check changes against the protected branch and the tenant suites. Include the explicit field input, scoped activity queries and recycle snapshot tests.
- Verify migration application before accepting traffic. Check the accepted quote amount and seller details on newly created records. Historical amounts already rounded by storage require reconciliation with their source.
- Recheck the release ID through staging before the browser walkthrough. Keep session material, generated identities and raw captures out of source control.
- Record blocked or partial cases separately from passes. A passing service suite alone cannot certify the corresponding user journey.

## Phase 1 Finance and access (16)

| ID | Severity | Area | Reported behavior |
|---|---|---|---|
| N001 | critical | Finance | Configured VAT omitted from tested renewal quotes |
| N002 | critical | Finance | Issued invoice PDFs change when issuer settings change |
| CX01 | high | Sales access | Deal amount writable at creation under a hidden, noneditable policy |
| N004 | high | Reporting | Win/Loss and Leaderboard add different currencies and label the sum as dollars |
| N005 | high | Reporting | Account health list ignores private sharing and exposes every company |
| N006 | high | Sales workspace | Deal totals count deals the user cannot see |
| N007 | high | Sales workspace | Recycle bin shows every deleted private account, contact and deal to sales reps |
| N008 | high | Sales workspace | Hidden contact phone still reaches the browser through the deal |
| N009 | high | Sales workspace | Outbox endpoints return hidden amount and phone |
| N010 | high | Administration | Enforce an explicit ceiling on delegated role grants |
| N011 | high | Administration | Deleting a custom role in use silently turns its users into SALES_REP |
| N012 | high | Administration | Signing out does not end the session on the server |
| N013 | high | Administration | Important administrator actions leave no audit entry |
| N075 | medium | Reporting | Company-wide pipeline and forecast totals are readable by every role |
| N079 | medium | Reporting | Leaderboard reveals revenue when amount is hidden |
| N083 | medium | Finance | Exchange-rate changes leave no audit entry |

## Phase 2 Operations and integrity (16)

| ID | Severity | Area | Reported behavior |
|---|---|---|---|
| CX02 | high | Service and automation | Reopened tickets exceed queue capacity |
| CX03 | high | Service and automation | Stale ticket assignment overwrites newer ownership |
| CX04 | high | Service and automation | Refreshing a refused enrollment shows a prior completion |
| N003 | high | Finance | Buyer cannot download the quote PDF |
| N014 | high | Service and automation | Pressing Evaluate on a shared segment deletes members the presser cannot see |
| N015 | high | Service and automation | Workflow Notify step ignores the chosen recipient and message |
| N016 | high | Service and automation | Journey Condition step is ignored |
| N017 | high | Service and automation | Escalation actions report done but do nothing |
| N018 | high | Administration | Main work pages stay English in Arabic mode and the user is not told |
| CX05 | medium | Service and automation | Relaunch counts completed contacts as new enrollments |
| CX06 | medium | Service and automation | Enrollment rows show technical references without customer links |
| N030 | medium | Finance | Commission uses the typed deal amount, not the accepted quote |
| N036 | medium | Finance | Prepare PDF sometimes fails with a generic error |
| N082 | medium | Sales workspace | Failed lists show zero totals above the error |
| N084 | medium | Finance | Reported revenue uses the amount typed on the deal, not the accepted offer |
| N086 | medium | Sales workspace | Refused access is presented as a loading failure with Retry |

## Phase 3 Role and workflow depth (60)

| ID | Severity | Area | Reported behavior |
|---|---|---|---|
| N019 | medium | Sales workspace | Deals and tasks can be handed to a read-only user, and the team loses the deal |
| N020 | medium | Sales workspace | "All open deals" shows only one pipeline and does not say so |
| N021 | medium | Reporting | Forecast is empty until currencies are set up, even for one currency |
| N022 | medium | Sales workspace | New deal is not restored after the session ends |
| N023 | medium | Sales workspace | Two people with the same name are identical in the Deals pickers |
| N024 | medium | Sales workspace | Error pop-ups for the sender after a transfer from the edit page |
| N025 | medium | Sales workspace | New deal shows programmer messages for missing fields |
| N026 | medium | Sales workspace | A saved lead cannot have its company, job title, rating or source corrected on its page |
| N027 | medium | Finance | Quote PDF does not name the seller |
| N028 | medium | Finance | Excel exports store every amount as text |
| N029 | medium | Finance | Finance is offered Export on contracts, billing, commission and products but is refused |
| N031 | medium | Finance | KWD commission is rounded to 2 decimals and cannot be paid |
| N032 | medium | Finance | Renewal period is 30 days at the full annual price |
| N033 | medium | Finance | Revenue report labelled "Net amount at issue" includes VAT |
| N034 | medium | Finance | Tax zone can be saved without a country, and tax settings cannot be edited or removed on screen |
| N035 | medium | Finance | A new offer on a deal with an accepted offer is "sent" but dead on arrival |
| N037 | medium | Service and automation | Tasks created by automation have the wrong title and no linked record |
| N038 | medium | Service and automation | Segments cannot select by contact job title |
| N039 | medium | Service and automation | Lead Score tab crashes |
| N040 | medium | Service and automation | Scoring rules ignore some fields that are filled in |
| N041 | medium | Service and automation | Both Retrain buttons on AI Models always fail |
| N042 | medium | Service and automation | Workflow wizard drops broken JSON without a warning |
| N043 | medium | Service and automation | With default private sharing, Customer Success cannot identify, open or link any customer |
| N044 | medium | Service and automation | A ticket cannot be corrected after creation |
| N045 | medium | Service and automation | Tickets paused for the customer show as late on the support home page |
| N046 | medium | Service and automation | No reply or comment notification for the assigned agent |
| N047 | medium | Service and automation | Customer Success sees Export on tickets but it always fails |
| N048 | medium | Service and automation | Ticket saves with a company, contact or assignee that does not exist, or a blank subject |
| N049 | medium | Service and automation | A ticket can be assigned to someone who may not open it |
| N050 | medium | Service and automation | Rep sees "Could not load tickets. Retry" on their own account |
| N051 | medium | Service and automation | Reps and Customer Success are not refused on creating lead scoring rules |
| N052 | medium | Service and automation | Knowledge view and helpful actions refused for readers |
| N053 | medium | Sales workspace | Merging contacts silently drops the only email address |
| N054 | medium | Sales workspace | Calendar ignores CRM tasks and says nothing is scheduled |
| N055 | medium | Sales workspace | Saved time zone and date format apply only to Tasks |
| N056 | medium | Data and documents | CSV list exports have no UTF-8 BOM |
| N057 | medium | Data and documents | List exports show internal ids instead of owner and company names |
| N058 | medium | Data and documents | Reps are offered Export and Import that always fail |
| N059 | medium | Sales workspace | New contact drawer cannot be used properly by keyboard |
| N060 | medium | Sales workspace | Form fields without accessible labels |
| N061 | medium | Sales workspace | Bulk action bar text is hard to read |
| N062 | medium | Data and documents | Uploaded documents cannot be deleted in the product |
| N063 | medium | Data and documents | Downloaded import error file has no reason or row number |
| N064 | medium | Sales workspace | Forms lose typed data without a warning |
| N065 | medium | Reporting | Default analytics panel is refused for sales managers |
| N066 | medium | Administration | Removed permissions keep working in open sessions |
| N067 | medium | Administration | Keys made on the API Keys page cannot use the published v1 API for quotes, invoices or products |
| N068 | medium | Administration | The published API address answers 404 |
| N069 | medium | Administration | User and settings audit entries lack old values and readable names |
| N070 | medium | Administration | System Settings and several feature switches appear to have no effect |
| N071 | medium | Administration | The Data Sharing page contradicts itself on the default |
| N072 | medium | Administration | Custom module records ignore private sharing |
| N073 | medium | Administration | Validation rules accept fields that do not exist (063) |
| N074 | medium | Administration | Deactivating a user is one click, with no confirmation or question about their records |
| N076 | medium | Administration | Session recovery inconsistent with concurrent refreshes. Ordinary idle return succeeded. |
| N077 | medium | Sales workspace | Edit of a protected field says saved but is discarded |
| N078 | medium | Reporting | Reps, support and read-only users can report on all staff activities |
| N080 | medium | Reporting | Win/Loss shows $0 revenue when amount is hidden |
| N081 | medium | Reporting | Leaderboard and Analytics show record ids instead of names |
| N085 | medium | Administration | Notice that explains private sharing never appears for administrators |

## Phase 4 Polish and regression (34)

| ID | Severity | Area | Reported behavior |
|---|---|---|---|
| N087 | low | Sales workspace | Concurrent contact creation can produce duplicates. Ordinary spaced clicks did not reproduce. |
| N088 | low | Sales workspace | Lead conversion refuses three-decimal KWD amounts |
| N089 | low | Sales workspace | Leads table is squeezed and cut off on a 1366 px screen |
| N090 | low | Sales workspace | Contact drawer: required company is unmarked and the error covers the Create button |
| N091 | low | Sales workspace | Board forgets the chosen pipeline on reload |
| N092 | low | Finance | Customers see discounts with up to 14 decimals |
| N093 | low | Finance | KWD balances under 0.010 cannot be paid |
| N094 | low | Finance | Invoice PDF date is the UTC day |
| N095 | low | Finance | Quotes list shows internal contact codes to finance |
| N096 | low | Finance | No Send action on the draft invoice page |
| N097 | low | Service and automation | Older journey API accepts unknown actions and made-up people |
| N098 | low | Service and automation | A made-up lead can be enrolled in a cadence |
| N099 | low | Service and automation | Articles linked to a ticket have no title |
| N100 | low | Service and automation | Each note mention creates two notifications |
| N101 | low | Service and automation | Note without a linked record fails with "Invalid body" |
| N102 | low | Service and automation | Resolving from the ticket list always fails |
| N103 | low | Service and automation | Double click on Resolve shows "Record not found" after success |
| N104 | low | Service and automation | No offline message when creating a ticket or replying |
| N105 | low | Service and automation | Tickets filter runs off the screen on a phone |
| N106 | low | Service and automation | Knowledge article shows an internal code as author |
| N107 | low | Sales workspace | Contact bulk bar and recycle bin offer actions the rep may not use |
| N108 | low | Data and documents | One blank line rejects the whole import file |
| N109 | low | Service and automation | Workflow editor widens the page at 390 px |
| N110 | low | Administration | Deleting a validation rule through /api/crm/validation-rules fails with 400 |
| N111 | low | Administration | Weak input checks in administration |
| N112 | low | Administration | Contact and lead creation is credited to "system" (082) |
| N113 | low | Sales workspace | Highest value sort looks like an outage when amount is hidden |
| N114 | low | Administration | Sidebar shows a name made from the email after sign in |
| N115 | low | Administration | Back after sign out shows a permission error page |
| N116 | low | Reporting | Funnel prints an unrounded percentage |
| N117 | low | Administration | Company name from sign up is asked again and is empty in the wizard |
| N118 | low | Administration | Requested page is lost at first sign-in on a new browser |
| N119 | low | Reporting | Company-wide analytics cuts three-decimal currencies to two decimals |
| N120 | low | Service and automation | Integrations switched off by the operator look like a fault |
