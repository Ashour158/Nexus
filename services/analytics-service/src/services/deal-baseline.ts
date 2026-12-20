import { z } from 'zod';
import type { ClickHouseClient } from '@clickhouse/client';
import { chDateTime } from '../lib/ch-datetime.js';
import { dealRecords } from './deal-state.js';
import { ratesService } from './rates.service.js';

const date = z.string().datetime();
const ledgerDeal = z.object({
  id: z.string().min(1), version: z.number().int().positive(),
  ownerId: z.string(), accountId: z.string(), pipelineId: z.string(), stageId: z.string(),
  currency: z.string().min(1), amount: z.number(),
  stageProbability: z.number().min(0).max(100),
  forecastCategory: z.enum(['PIPELINE', 'COMMIT', 'BEST_CASE', 'OMITTED', 'CLOSED']),
  status: z.enum(['OPEN', 'DORMANT', 'WON', 'LOST']),
  deletedAt: date.nullable(), createdAt: date,
  expectedCloseDate: date.nullable(), actualCloseDate: date.nullish(),
});
type Deal = z.infer<typeof ledgerDeal>;
const pageSchema = z.object({
  success: z.literal(true), data: z.array(ledgerDeal), hasMore: z.boolean(),
  nextCursor: z.string().min(1).nullish(),
});

function baselineRows(tenantId: string, deal: Deal, convert: Awaited<ReturnType<typeof ratesService.getConverter>>) {
  const { baseAmount, baseCurrency } = convert(deal.amount, deal.currency);
  const row = {
    tenant_id: tenantId, is_baseline: 1, deal_id: deal.id, deal_version: deal.version,
    owner_id: deal.ownerId, account_id: deal.accountId, stage_id: deal.stageId,
    pipeline_id: deal.pipelineId, status: deal.status,
    event_type: 'deal.created', occurred_at: chDateTime(deal.createdAt),
    currency: deal.currency, amount: deal.amount, base_amount: baseAmount, base_currency: baseCurrency,
    probability: deal.stageProbability, probability_set: 1, forecast_category: deal.forecastCategory,
    expected_close_date: deal.expectedCloseDate?.slice(0, 10) ?? '', expected_close_date_set: 1,
  };
  const rows = [row];
  if (deal.status === 'WON' || deal.status === 'LOST') {
    // Never assign historical revenue to a fabricated month.
    if (!deal.actualCloseDate) throw new Error('Closed deal lacks a close date');
    rows.push({
      ...row, event_type: deal.status === 'WON' ? 'deal.won' : 'deal.lost',
      occurred_at: chDateTime(deal.actualCloseDate), forecast_category: 'CLOSED',
    });
  }
  if (deal.deletedAt) {
    rows.push({ ...row, event_type: 'deal.archived', occurred_at: chDateTime(deal.deletedAt) });
  }
  return rows;
}

interface Projected {
  deal_id: string; owner_id: string; stage_id: string; pipeline_id: string; account_id: string;
  currency: string; amount: string | number; probability: number; event_type: string;
  forecast_category: string; expected_close_date: string; occurred_at: string;
}

function matches(deal: Deal, row: Projected, closed: boolean) {
  if (deal.ownerId !== row.owner_id || deal.stageId !== row.stage_id || deal.pipelineId !== row.pipeline_id ||
      deal.accountId !== row.account_id || deal.currency !== row.currency || deal.amount !== Number(row.amount)) return false;
  if (closed) return row.event_type === 'deal.' + deal.status.toLowerCase() &&
    row.occurred_at === chDateTime(deal.actualCloseDate);
  return deal.stageProbability === Number(row.probability) && deal.forecastCategory === row.forecast_category &&
    row.expected_close_date === (deal.expectedCloseDate?.slice(0, 10) ?? '');
}

/**
 * Append ledger baselines only. Never drop live events or replace a newer revision.
 * Repeating a partially completed run is safe. Reconcile the actual projections,
 * including orphaned ClickHouse deals absent from the ledger, before declaring success.
 */
export async function rebuildDealBaseline(
  client: ClickHouseClient, tenantId: string, readPage: (cursor?: string) => Promise<unknown>,
) {
  const ledger = new Map<string, Deal>();
  let cursor: string | undefined;
  do {
    const page = pageSchema.parse(await readPage(cursor));
    for (const deal of page.data) {
      if (ledger.has(deal.id)) throw new Error('Repeated deal in CRM snapshot');
      ledger.set(deal.id, deal);
    }
    if (page.hasMore && (!page.nextCursor || page.nextCursor !== page.data.at(-1)?.id)) {
      throw new Error('Missing or inconsistent CRM pagination cursor');
    }
    cursor = page.hasMore ? page.nextCursor! : undefined;
  } while (cursor);

  // Check every ID, including orphan edits with no lifecycle event. Those
  // cannot appear in either projected view and would otherwise go unnoticed.
  const current = await client.query({
    query: `SELECT deal_id, max(deal_version) AS latest, maxIf(deal_version, is_baseline = 1) AS baseline
      FROM deal_events WHERE tenant_id = {tenantId:String} GROUP BY deal_id`,
    query_params: { tenantId }, format: 'JSONEachRow',
  });
  const mismatches = new Set<string>();
  const pending = new Map(ledger);
  let orphaned = 0;
  for (const row of await current.json<{ deal_id: string; latest: string; baseline: string }>()) {
    const deal = ledger.get(row.deal_id);
    if (!deal) orphaned++;
    if (!deal || Number(row.latest) > deal.version) {
      mismatches.add(row.deal_id);
      pending.delete(row.deal_id);
    } else if (Number(row.baseline) === deal.version) {
      pending.delete(row.deal_id);
    }
  }
  const convert = await ratesService.getConverter(tenantId);
  const values = [...pending.values()].flatMap(deal => baselineRows(tenantId, deal, convert));
  if (values.length) await client.insert({ table: 'deal_events', values, format: 'JSONEachRow' });

  const counts = { open: 0, closed: 0 };
  for (const state of ['open', 'closed'] as const) {
    const closed = state === 'closed';
    const expected = new Map([...ledger].filter(([, deal]) => !deal.deletedAt && (closed
      ? deal.status === 'WON' || deal.status === 'LOST'
      : deal.status === 'OPEN' && !['CLOSED', 'OMITTED'].includes(deal.forecastCategory))));
    const result = await client.query({
      query: `SELECT deal_id, owner_id, stage_id, pipeline_id, account_id, currency, amount, probability,
        event_type, forecast_category, expected_close_date, occurred_at FROM ${dealRecords(state)}`,
      query_params: { tenantId }, format: 'JSONEachRow',
    });
    const rows = await result.json<Projected>();
    counts[state] = rows.length;
    for (const row of rows) {
      const deal = expected.get(row.deal_id);
      if (!deal || !matches(deal, row, closed)) mismatches.add(row.deal_id);
      expected.delete(row.deal_id);
    }
    for (const id of expected.keys()) mismatches.add(id);
  }
  return { dataset: 'deals', rebuilt: pending.size, ...counts, orphaned, mismatches: mismatches.size };
}
