import type { ClickHouseClient } from '@clickhouse/client';

// Keep the old physical table for rollback. Its grouping key collapsed
// unrelated contacts, so it is never a source for the new projection.
export async function ensureContactSummary(client: ClickHouseClient): Promise<void> {
  const result = await client.query({
    query: "SELECT engine FROM system.tables WHERE database = currentDatabase() AND name = 'contacts_summary'",
    format: 'JSONEachRow',
  });
  const [existing] = await result.json<{ engine: string }>();
  if (existing && existing.engine !== 'View') {
    await client.command({ query: 'RENAME TABLE contacts_summary TO contacts_summary_legacy' });
  }
  await client.command({ query: `CREATE VIEW IF NOT EXISTS contacts_summary AS
SELECT tenant_id, tupleElement(latest, 1) AS account_id, '' AS industry, '' AS region,
       count() AS contact_count,
       countIf(tupleElement(latest, 2) = 'contact.active_snapshot') AS active_count,
       fromUnixTimestamp64Milli(max(revision)) AS updated_at
FROM (
  SELECT tenant_id, contact_id,
         argMax(tuple(account_id, event_type), tuple(ledger_ms, ledger_us)) AS latest,
         max(ledger_ms) AS revision
  FROM contact_events WHERE ledger_ms > 0 AND contact_id != ''
  GROUP BY tenant_id, contact_id
)
WHERE tupleElement(latest, 2) != 'contact.deleted_snapshot'
GROUP BY tenant_id, tupleElement(latest, 1)` });
}
