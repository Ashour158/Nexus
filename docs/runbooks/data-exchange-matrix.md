# Data exchange and bulk changes

This matrix covers the signed-in register controls. Exports include the permitted columns. Guided imports can create records and apply reviewed external ID updates. A dash means the operation is unavailable from that register.

| Register | CSV and XLSX download | CSV and XLSX import | Batch operations |
| --- | --- | --- | --- |
| Accounts, contacts | Yes | Guided | Tag, reassign, archive |
| Leads, deals | Yes | Guided | CRM API supports restricted update, tag, reassign and archive. Use the register's existing selection controls where offered. |
| Tasks | Yes, TASK only | Guided, linked to one account | Priority, archive |
| Activities | Yes | Guided, account-linked TASK, CALL or FOLLOW_UP | Priority, archive in list view |
| Tickets | Yes | — | Priority |
| Quotes, RFQs, orders, invoices, contracts, products | Yes | — | — |
| Billing subscriptions | Yes, finance subscriptions | — | — |
| Commission statements | Yes, incentive statements | — | — |
| Campaigns, knowledge articles | Yes, summary columns | — | — |
| Custom modules | Active module, supported scalar fields, clear search first | — | Preview and correct one permitted scalar field across selected records |
| Audit history, workflows, AI actions and other unlisted modules | No shared register control | — | — |

## Operating limits

- Use a tenant login with data import or export permission and the corresponding source permissions. Export forwards the actor's token to the owning list route. It records a preparation receipt before returning data. The receipt for an Excel request records xlsx. The browser generates the workbook from projected JSON. A preparation receipt does not prove that an operator saved or shared the file. Excel cells are text to preserve IDs, leading zeros and exact decimal values.
- The export control confirms scope, count and format before saving. Accounts, contacts and leads prefer selected IDs. Those screens plus tasks, activities, deals, invoices, orders, products, active quotes and tickets can export displayed IDs. An absent or duplicate ID fails the request. Exact selections support 1–5,000 IDs. Server filters apply only the supplied source filters. All permitted includes every accessible source page within the limits below. Neither broader option uses local search or selection. Review the result before sharing. Excel and custom record exports are capped at 5,000 rows. Standard exports stop at 100,000 rows or 1,000 pages, subject to source limits and timeouts. Commission exports enforce the requesting rep's owner ID unless the actor is an administrator. Commission results of 500 rows or more are rejected to prevent silent truncation. Exports include adjustments due, hold reasons and the statement revision. Narrow the period or status before exporting.
- Upload a UTF-8 CSV or plain XLSX of at most 5 MB and 5,000 data rows. Use one visible worksheet starting at A1 with up to 64 columns. Format all cells as text before entering values. Omit formulas, hyperlinks, macros and embedded files. The workbook reader also checks a 16 MB expanded size limit.
- Download a starter, map each field once and preview. For tasks and activities supply subject and an existing accountId visible to the importer. Activities also require type. Optional priority is LOW, NORMAL, HIGH or URGENT. Use YYYY-MM-DD at midnight UTC or an ISO UTC timestamp ending in Z. No related invitations or messages are sent by the importer.
- Duplicate suggestions use visible records. For work items the comparison uses account, type, subject and due time. The writer verifies the account again, sets the owner to the importing actor, and requires a creation receipt. Review failed rows individually before retrying. A timeout after submission can leave the final state uncertain. CRM upload jobs require a signed-in caller and do not run on a cron schedule.
- Bulk edit for tasks, activities and tickets uses a snapshot of the current page, up to 100 records. It runs each ordinary edit or archive in sequence, checks the returned ID and change, and reports unresolved rows. Keep the dialog open until it finishes. An archive requires an additional checkbox. Tickets use MEDIUM instead of NORMAL and do not offer archive. Financial lifecycle transitions, statement approval, mass sending and audit deletion are excluded.
- Core CRM bulk APIs accept up to 500 IDs for tagging or soft deletion and up to 1,000 for updates or reassignment. Reassignment is restricted to managers or administrators. Changes can succeed independently. Check skipped records and unconfirmed writes before any retry.

## Pilot verification

1. Sign in as a representative. Download the account directory and starter workbook. Create a task with a visible account, then preview the same file again. Check the duplicate suggestion and ensure no second task appears without submission.
2. Include an invalid date and a different workspace's test account. Confirm the date is caught at preview, the inaccessible account fails before creation, and valid work survives.
3. Use one editable and one locked activity in a priority batch. Verify the result and refresh the register. Archive a disposable activity separately and verify it disappears. Check ticket priority without changing its lifecycle state.
4. Compare CSV and Excel for the same source filters. Verify a representative cannot export another owner's statements and an unauthorized export yields no file. Confirm the receipt contains no exported row values.
5. Keep provider adapters disabled. These checks do not exercise third-party deliveries or payments.

### Repeat imports

For any of the six CRM imports, map a source-specific externalId such as legacy:lead:248. Use 1–150 ASCII letters, digits, periods, underscores, colons, slashes and hyphens, beginning with a letter or digit. IDs are case sensitive. Tasks and activities share one identity namespace. Other modules and tenants remain separate.

A unique reservation stops a second submission even if the row changed or the first response was lost. The preview reports a known key and the write independently checks it. This mapping is optional. Rows without a key use existing preview and request deduplication. New imports cannot infer external keys for existing records.

Reconcile an unresolved key against the source job, CRM activity history and the owning record before any retry. A null recordId indicates an unconfirmed outcome. The identifier alone grants no read or write access.

Choose **Apply external ID updates** after reviewing the changed fields. Blank cells preserve existing values. Updates cannot move account links, stage, pipeline, type or currency. Each update uses the CRM revision observed at preview. A conflict requires a new preview. A separate receipt for each changed row records its prior cells and the revision returned by the CRM. The importing user can open **View update receipt** and choose **Undo updates**. The service checks the current permissions and revision again before restoring those fields. New records remain. A pending or uncertain result requires manual review before retry.

### Custom record corrections

Select active records on the current page, choose one field and preview. The API accepts up to 100 unique record IDs with their revisions. Allowed types are text, numeric, boolean, date, date-time and single choice. The server excludes unique fields, calculated values, links, monetary fields, ownership, consent and status. Records can succeed independently. Preview failed rows again to review current values before applying a retry. Group counts cover all visible active records, across pages. Their CSV download requires analytics export permission and refreshes the source before returning the file.
