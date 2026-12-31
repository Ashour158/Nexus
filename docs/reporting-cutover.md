# Order and contact reporting cutover

Do this for **each tenant** before enabling the two current-record reports. Keep the previous application images and database backup until the verification window closes. The upgrade preserves the physical contacts_summary table under contacts_summary_legacy. Never use that table to rebuild counts.

1. Pause writes to CRM and Finance and let existing outboxes and consumers drain. Record per-tenant source totals and the expected set of tenants using the release checklist. Use a maintenance window because each revision migration takes a short exclusive table lock.
2. Apply the CRM and Finance snapshot migrations ending in 110000, followed by the revision migrations ending in 120000. Then apply each service’s 130000 clock guard migration. Skip migrations already applied. Prisma db push alone does not install database triggers.
3. Start updated CRM and Finance, then Analytics. The latter creates or replaces contacts_summary and checks three-decimal order amounts and revision columns. Confirm workers have resumed before the next step. Keep report traffic paused.
4. Use a tenant-scoped administrator token from the approved secret store. Set ANALYTICS_ORIGIN to the HTTPS origin routing to the Analytics service, ANALYTICS_TOKEN to the token and CRM_TENANT_ID to its tenant. Keep credentials out of shell history and release logs. The direct path is /api/v1/analytics/admin/ledgers.
5. Run the read-only gate below. It checks the tenant, API revision, trigger and reporting schema readiness, six source registers, pending delivery and two subsequent stable reads. A mismatch blocks release. Reconcile any deal baseline separately in Forecast. A timeout, stalled delivery or failed preflight requires diagnosis before backfill.

```sh
node scripts/qa/reporting-cutover.mjs
```

6. To backfill or repair, run the following command. It performs a full read before a conditional POST and confirms the result with two new reads. It writes analytical snapshots only. It does not issue invoices, send notifications or manufacture historical activity. The source clock reserves an intervening revision for each repair. A newer transaction wins even when its business timestamp equals the earlier one.

```sh
node scripts/qa/reporting-cutover.mjs --repair
```

7. Compare the returned books with the independent source totals. Contacts include soft-deleted rows for tombstone verification and orders include cancellations for audit. In the visible reports, separately check current contacts per account and non-cancelled totals per currency. Revision 3 of the gate compares every source ID and its revision, requires soft-deletion tombstones and independently counts projected contacts and orders. An unmatched live ID blocks release. Investigate the original delivery and restore its missing tombstone from trusted evidence. The gate never removes customer records. Exercise a transfer, delete, restore, cancellation and duplicate replay on isolated fixtures.
8. Enable traffic only after every tenant passes. Keep failures isolated and retain redacted evidence. If reverting application images, pause ingestion first. Do not drop the legacy table, remove revision columns, or run old consumers against the new contacts_summary view.
