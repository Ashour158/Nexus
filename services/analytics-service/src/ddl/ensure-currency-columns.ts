import type { ClickHouseClient } from '@clickhouse/client';

/**
 * Idempotently ensure the base-currency columns exist on the ClickHouse
 * write-models. This is additive and safe to run on every boot: ClickHouse
 * supports `ADD COLUMN IF NOT EXISTS`, so re-running is a no-op.
 *
 * We store the roll-up-correct amount as `base_amount` (in the tenant base
 * currency) ALONGSIDE the original `amount`/`total`, plus `base_currency` so the
 * read-models remain self-describing. Existing rows get the column default (0 /
 * ''); aggregate queries fall back to the original amount for those rows.
 *
 * GUARANTEE: never throws out of `ensureCurrencyColumns`. A migration failure
 * (e.g. table not yet created, ClickHouse briefly unreachable) must NOT block the
 * service or event ingestion — projections already degrade to 1:1 and can insert
 * once the columns land on a later boot.
 */

/** table -> the "amount-like" columns that get a base_* companion */
const EVENT_TABLES: Array<{ table: string }> = [
  { table: 'deal_events' },
  { table: 'quote_events' },
  { table: 'invoice_events' },
  { table: 'order_events' },
];

const SUMMARY_ALTERS: string[] = [
  // deals_summary: base companions for total_amount + weighted_amount
  `ALTER TABLE deals_summary ADD COLUMN IF NOT EXISTS base_total_amount Decimal128(3) DEFAULT 0`,
  `ALTER TABLE deals_summary ADD COLUMN IF NOT EXISTS base_weighted_amount Decimal128(3) DEFAULT 0`,
  `ALTER TABLE deals_summary ADD COLUMN IF NOT EXISTS base_currency String DEFAULT ''`,
  // quotes_summary: base companion for total
  `ALTER TABLE quotes_summary ADD COLUMN IF NOT EXISTS base_total Decimal128(3) DEFAULT 0`,
  `ALTER TABLE quotes_summary ADD COLUMN IF NOT EXISTS base_currency String DEFAULT ''`,
  // invoices_summary: base companions for total_amount + paid_amount
  `ALTER TABLE invoices_summary ADD COLUMN IF NOT EXISTS base_total_amount Decimal128(3) DEFAULT 0`,
  `ALTER TABLE invoices_summary ADD COLUMN IF NOT EXISTS base_paid_amount Decimal128(3) DEFAULT 0`,
  `ALTER TABLE invoices_summary ADD COLUMN IF NOT EXISTS base_currency String DEFAULT ''`,
];

async function runCommand(client: ClickHouseClient, query: string): Promise<void> {
  // @clickhouse/client exposes `command` for DDL that returns no rows.
  await (client as unknown as { command: (o: { query: string }) => Promise<unknown> }).command({
    query,
  });
}

export async function ensureCurrencyColumns(client: ClickHouseClient): Promise<void> {
  const statements: string[] = [];
  for (const { table } of EVENT_TABLES) {
    statements.push(
      `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS base_amount Decimal128(3) DEFAULT 0`,
      `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS base_currency String DEFAULT ''`
    );
  }
  // deal_events gains a per-deal `probability` column (0-100 win probability)
  // so the weighted-pipeline forecast can use the real per-stage probability
  // instead of a flat default. Additive + idempotent; existing rows default to 0
  // and the forecast query falls back to its sane default for those.
  statements.push(
    `ALTER TABLE deal_events ADD COLUMN IF NOT EXISTS probability Float64 DEFAULT 0`
  );
  // deal_events gains a `forecast_category` column (PIPELINE|BEST_CASE|COMMIT|
  // CLOSED) carried on the deal.* event payloads by crm-service. Additive +
  // idempotent; existing rows default to '' and the forecast group-by-category
  // query treats empty/unknown as PIPELINE.
  statements.push(
    `ALTER TABLE deal_events ADD COLUMN IF NOT EXISTS forecast_category String DEFAULT ''`
  );
  // deal_events gains `probability_set` (0|1) so an explicit 0% stage/deal
  // probability is preserved as 0% instead of being skipped, and
  // `expected_close_date` (YYYY-MM-DD) so monthly forecast bucketing uses the
  // deal's expected closing period instead of last-activity month.
  statements.push(
    // Legacy create/update rows always carried amounts. A new partial edit
    // can omit the amount or explicitly clear the date, independent of 0/''.
    `ALTER TABLE deal_events ADD COLUMN IF NOT EXISTS deal_version UInt64 DEFAULT 0`,
    `ALTER TABLE deal_events ADD COLUMN IF NOT EXISTS status String DEFAULT ''`,
    `ALTER TABLE deal_events ADD COLUMN IF NOT EXISTS is_baseline UInt8 DEFAULT 0`,
    `ALTER TABLE deal_events ADD COLUMN IF NOT EXISTS amount_set UInt8 DEFAULT 1`,
    `ALTER TABLE deal_events ADD COLUMN IF NOT EXISTS expected_close_date_set UInt8 DEFAULT 0`,
    `ALTER TABLE deal_events ADD COLUMN IF NOT EXISTS probability_set UInt8 DEFAULT 0`,
    `ALTER TABLE deal_events ADD COLUMN IF NOT EXISTS expected_close_date String DEFAULT ''`
  );

  // Recovery snapshots belong to current-record reports only. Event reports
  // must never treat a backfilled record as fresh business activity.
  for (const table of ['lead_events', 'invoice_events', 'quote_events', 'order_events', 'contact_events']) {
    statements.push(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ledger_ms Int64 DEFAULT 0`);
  }
  // Old creation events cannot establish whether the quote was already under review.
  statements.push(`ALTER TABLE quote_events ADD COLUMN IF NOT EXISTS status String DEFAULT ''`);
  statements.push(`ALTER TABLE quote_events ADD COLUMN IF NOT EXISTS ledger_us Int64 DEFAULT 0`);
  for (const table of ['contact_events', 'order_events']) {
    statements.push(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ledger_us Int64 DEFAULT 0`);
  }
  statements.push(...SUMMARY_ALTERS);
  // Widen existing event storage too. Increasing precision preserves the
  // integer range of Decimal64(2) while admitting three fractional digits.
  for (const { table } of EVENT_TABLES) {
    const money = table === 'deal_events' ? 'amount' : 'total';
    statements.push(`ALTER TABLE ${table} MODIFY COLUMN IF EXISTS ${money} Decimal128(3), MODIFY COLUMN IF EXISTS base_amount Decimal128(3) DEFAULT 0`);
  }

  for (const query of statements) {
    try {
      await runCommand(client, query);
    } catch (err) {
      // Non-fatal: log and continue. A single failing ALTER (e.g. table missing)
      // must not abort the others or the boot sequence.
      // eslint-disable-next-line no-console
      console.warn(
        JSON.stringify({
          level: 'warn',
          service: 'analytics-service',
          component: 'ddl',
          message: 'ensureCurrencyColumns: statement failed (non-fatal)',
          query,
          error: (err as Error)?.message,
        })
      );
    }
  }
}
