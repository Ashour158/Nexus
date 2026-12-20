// From the checkout root run node --import tsx scripts/ci/check-starter-queries.mts
// Uses only the pinned local image and an ephemeral database, with no network.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { STARTER_TEMPLATES } from '../../apps/web/src/app/(dashboard)/analytics/reports/builder/starters.js';
import { compileDrillDown, compileReportSpec } from '../../services/analytics-service/src/services/query.compiler.js';
import { createForecastAnalyticsService } from '../../services/analytics-service/src/services/forecast.analytics.js';
import { createPipelineAnalyticsService } from '../../services/analytics-service/src/services/pipeline.analytics.js';
import { createRevenueAnalyticsService } from '../../services/analytics-service/src/services/revenue.analytics.js';
import { createQueryAnalyticsService } from '../../services/analytics-service/src/services/query.analytics.js';
import { rebuildDealBaseline } from '../../services/analytics-service/src/services/deal-baseline.js';
import { ratesService } from '../../services/analytics-service/src/services/rates.service.js';
import { validateReportSpec } from '../../services/reporting-service/src/lib/report-spec.js';

const image = readFileSync('docker-compose.yml', 'utf8')
  .match(/image:\s+(clickhouse\/clickhouse-server@sha256:[a-f0-9]{64})/)?.[1];
assert(image, 'Expected a pinned ClickHouse image');
let sql = readFileSync('services/analytics-service/src/ddl/init.sql', 'utf8');
const events: Record<string, string> = {
  deals: 'deal.created', quotes: 'quote.created', leads: 'lead.created',
  invoices: 'invoice.sent', tickets: 'ticket.created', commissions: 'commission.calculated',
};
const checks: Array<{ key: string; count: string; amount?: string }> = [];
for (const template of STARTER_TEMPLATES) {
  const report = validateReportSpec({
    ...template,
    measures: template.measures.map(({ field, agg, alias }) => ({ field, agg, alias })),
  });
  assert.deepEqual(report.errors, []);
  const count = template.measures.find(m => m.agg === 'count')!;
  const amount = template.measures.find(m => m.agg === 'sum');
  const table = count.field.replace('_id', '_events');
  const event = events[template.dataset];
  assert(event);
  // Duplicate delivery and a second tenant with different IDs and values.
  const money = amount ? ',' + amount.field + ',base_amount,base_currency' : '';
  const row = (tenant: string, id: string, base: number) =>
    `('${tenant}','${id}','${event}','2026-12-01 12:00:00'${amount ? ",150," + base + ",'USD'" : ''})`;
  const record = row('test', 'visible', 75);
  sql += `\nINSERT INTO ${table} (tenant_id,${count.field},event_type,occurred_at${money})
    VALUES ${record},${record},${row('other', 'hidden', 999)};\n`;
  for (const compile of [compileReportSpec, compileDrillDown]) {
    const query = compile(report.spec, 'test');
    assert.deepEqual(query.params, { tenantId: 'test' });
    sql += query.sql + ' FORMAT JSONEachRow;\n';
  }
  checks.push({ key: count.field, count: count.alias, amount: amount?.alias });
}

const result = execFileSync('docker', [
  'run', '--rm', '-i', '--pull=never', '--network=none', '--memory=512m', '--cpus=1',
  '--entrypoint', 'clickhouse-local', image, '--path=/tmp/validate',
  '--max_threads=1', '--param_tenantId=test', '--multiquery',
], { input: sql, encoding: 'utf8', timeout: 90_000 });
const rows = result.trim().split(/\r?\n/).map(line => JSON.parse(line));
assert.equal(rows.length, checks.length * 2);
for (const [i, check] of checks.entries()) {
  assert.equal(Number(rows[i * 2][check.count]), 1, check.count);
  if (check.amount) assert.equal(Number(rows[i * 2][check.amount]), 75, check.amount);
  assert.equal(rows[i * 2 + 1][check.key], 'visible', check.key);
}
console.log(`Verified ${checks.length} starter reports and their drill-downs in ClickHouse`);

// Exercise the actual service SQL with current FX, separately from the raw
// compiler checks above. Isolate each query in a disposable, offline database.
const schema = readFileSync('services/analytics-service/src/ddl/init.sql', 'utf8').split(';')[0];
const now = Date.now();
const timestamp = (index: number) => new Date(now - 100_000 + index * 1_000)
  .toISOString().replace('T', ' ').replace('Z', '');
const fixtures: object[] = [];
function emit(deal: string, type: string, version: number, fields: object = {}) {
  fixtures.push({
    tenant_id: 'test', deal_id: deal, event_type: 'deal.' + type, deal_version: version,
    occurred_at: timestamp(version), ...fields,
  });
}
const original = {
  stage_id: 'initial', amount: 5000, currency: 'USD', probability: 40,
  probability_set: 1, expected_close_date: '2027-01-01', owner_id: 'rep', pipeline_id: 'sale',
};
for (const id of ['edited', 'zero', 'archived', 'deleted', 'restored', 'won', 'lost', 'reopened']) {
  emit(id, 'created', 1, original);
}
emit('edited', 'updated', 2, { amount: 100, currency: 'EUR', expected_close_date: '2027-03-18' });
emit('edited', 'stage_changed', 3, { stage_id: 'review', probability: 0, probability_set: 1 });
emit('edited', 'updated', 4, { amount_set: 0 });
emit('edited', 'created', 1, { ...original, tenant_id: 'other' });
emit('zero', 'updated', 2, { amount: 0, currency: 'USD', expected_close_date_set: 1 });
emit('archived', 'archived', 2);
emit('archived', 'updated', 3, original);
emit('deleted', 'deleted', 2);
emit('restored', 'archived', 2);
emit('restored', 'restored', 3);
emit('won', 'won', 2, original);
emit('won', 'reopened', 3);
emit('won', 'won', 4, { ...original, amount: 500 });
emit('won', 'won', 4, { ...original, amount: 500 }); // repeat delivery
emit('lost', 'lost', 2, original);
emit('lost', 'updated', 3, original);
emit('reopened', 'won', 2, original);
emit('reopened', 'reopened', 3, {
  occurred_at: timestamp(2), probability_set: 1, probability: 30, stage_id: 'review',
});
const client = {
  async insert({ table, values }: { table: string; values: object[] }) {
    assert.equal(table, 'deal_events');
    fixtures.push(...values);
  },
  async query({ query, query_params }: { query: string; query_params: Record<string, string> }) {
    const setup = schema + ';\nINSERT INTO deal_events FORMAT JSONEachRow\n' +
      fixtures.map(row => JSON.stringify(row)).join(' ') + '\n;\n';
    const result = execFileSync('docker', [
      'run', '--rm', '-i', '--pull=never', '--network=none', '--memory=512m', '--cpus=1',
      '--entrypoint', 'clickhouse-local', image!, '--path=/tmp/validate', '--max_threads=1',
      '--prefer_column_name_to_alias=1',
      ...Object.entries(query_params).map(([k, v]) => '--param_' + k + '=' + v), '--multiquery',
    ], { input: setup + query + ' FORMAT JSONEachRow;', encoding: 'utf8', timeout: 90_000 });
    return { json: async () => result.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) };
  },
} as never;
ratesService.snapshot = async () => ({ baseCurrency: 'USD', fetchedAt: now, toBase: { EUR: '2' } });
const forecast = await createForecastAnalyticsService(client).getWeightedPipeline('test');
assert.equal(forecast.totalPipeline, '10200.00');
assert.equal(forecast.weightedPipeline, '3500.00');
assert.equal(forecast.winRatePct, 50);
assert.equal(forecast.excludedCount, 0);
assert.deepEqual(forecast.forecastByMonth, [
  { month: '2027-01', total: '10000.00', weighted: '3500.00' },
  { month: '2027-03', total: '200.00', weighted: '0.00' },
  { month: 'Unscheduled', total: '0.00', weighted: '0.00' },
]);
const report = await createQueryAnalyticsService(client).runReport('test', {
  dataset: 'deals', perRecord: true, dimensions: [{ field: 'stage_id' }],
  measures: [{ field: 'amount', agg: 'sum', alias: 'pipeline_value' }],
});
assert.equal(report.rows.find(r => r.stage_id === 'review')?.pipeline_value, 5200);
const funnel = await createPipelineAnalyticsService(client).getFunnelConversion('test', {
  from: timestamp(2), to: timestamp(4),
});
assert.equal(funnel.find(row => row.stageId === 'review')?.value, 5200);
const closed = await createPipelineAnalyticsService(client).getPipelineSummary('test', 'sale');
assert.equal(closed.totalDeals, 2);
assert.equal(closed.totalValue, 5500);
const revenue = await createRevenueAnalyticsService(client).getRevenueSummary('test', {
  year: Number(timestamp(4).slice(0, 4)),
});
assert.equal(revenue.wonDeals, 1);
assert.equal(revenue.totalRevenue, 500);
console.log('Verified edited, archived, deleted, restored and reopened deals with tenant FX in ClickHouse');

fixtures.length = 0;
const pipeline = { ...original, status: 'OPEN', forecast_category: 'PIPELINE' };
const service = createForecastAnalyticsService(client);
const reports = createQueryAnalyticsService(client);
const spec = { dataset: 'deals', perRecord: true };
async function assertPipeline(ids: string[], total: string, weighted: string) {
  const result = await service.getWeightedPipeline('test');
  assert.equal(result.totalPipeline, total);
  assert.equal(result.weightedPipeline, weighted);
  assert.deepEqual(result.forecastByCategory.find(row => row.category === 'PIPELINE'), {
    category: 'PIPELINE', total, weighted, dealCount: ids.length,
  });
  const details = await reports.runDrillDown('test', { ...spec, columns: ['deal_id', 'amount'] });
  assert.deepEqual(details.rows.map(row => row.deal_id).sort(), ids.sort());
  assert.equal(details.rows.reduce((sum, row) => sum + Number(row.amount), 0), Number(total));
  return result;
}

emit('kept', 'created', 1, { ...pipeline, amount: 1000 });
emit('edited', 'created', 1, pipeline);
emit('edited', 'updated', 2, { ...pipeline, forecast_category: 'OMITTED' });
emit('edited', 'updated', 3, { ...pipeline, tenant_id: 'other' });
emit('dormant', 'created', 1, pipeline);
emit('dormant', 'updated', 2, { ...pipeline, status: 'DORMANT' });
emit('inconsistent', 'created', 1, { ...pipeline, forecast_category: 'CLOSED' });
await assertPipeline(['kept'], '1000.00', '400.00');
const stage = await reports.runReport('test', {
  ...spec, dimensions: [{ field: 'stage_id' }, { field: 'owner_id' }],
  measures: [{ field: 'amount', agg: 'sum', alias: 'value' }, { field: 'deal_id', agg: 'count', alias: 'deals' }],
});
assert.deepEqual(stage.rows, [{ stage_id: 'initial', owner_id: 'rep', value: 1000, deals: 1 }]);
emit('edited', 'updated', 3, pipeline);
fixtures.push(...fixtures.slice().reverse());
await assertPipeline(['kept', 'edited'], '6000.00', '2400.00');
for (const [deal, amount] of [['kept', 1000], ['edited', 5000]] as const) {
  emit(deal, 'updated', 4, { ...pipeline, amount, probability: 10 });
}
await assertPipeline(['kept', 'edited'], '6000.00', '600.00');
console.log('Verified forecast membership, stage updates, duplicate-safe reversal and drill-down IDs');

fixtures.length = 0;
emit('skew', 'created', 1, pipeline);
emit('skew', 'updated', 3, {
  ...pipeline, amount: 1000, expected_close_date: '', expected_close_date_set: 1, occurred_at: timestamp(4),
});
emit('skew', 'updated', 2, { ...pipeline, amount: 8000, occurred_at: timestamp(5) });
emit('skew', 'updated', 0, { ...pipeline, amount: 9000, occurred_at: timestamp(6) });
emit('legacy', 'created', 0, { amount: 1000, currency: 'USD', probability: 20 });
emit('legacy', 'updated', 0, { amount: 2000, currency: 'USD', occurred_at: timestamp(1) });
emit('restored', 'restored', 5, pipeline);
emit('sparse', 'restored', 5, { amount_set: 0 });
emit('terminal', 'created', 1, pipeline);
emit('terminal', 'won', 2, { ...pipeline, occurred_at: timestamp(1) });
emit('terminal', 'updated', 2, { ...pipeline, occurred_at: timestamp(9) });
emit('terminal', 'restored', 3, { ...pipeline, status: 'WON' });
fixtures.push(...fixtures.slice().reverse());
const recovered = await assertPipeline(['skew', 'legacy', 'restored'], '8000.00', '2800.00');
assert.deepEqual(recovered.forecastByMonth.find(row => row.month === 'Unscheduled'),
  { month: 'Unscheduled', total: '1000.00', weighted: '400.00' });
assert.equal(recovered.forecastByMonth.some(row =>
  row.month === timestamp(1).slice(0, 7) && Number(row.total) >= 2000), true);
console.log('Verified version precedence, legacy ordering, cleared dates and restore-only history');

fixtures.length = 0;
const ledger = {
  ownerId: 'rep', accountId: 'acct', stageId: 'review', pipelineId: 'sale', amount: 1000, currency: 'USD',
  version: 3, stageProbability: 0, forecastCategory: 'PIPELINE', status: 'OPEN', deletedAt: null,
  expectedCloseDate: null, createdAt: '2026-01-01T00:00:00.000Z',
};
const readPage = async (cursor?: string) => cursor === undefined
  ? { success: true, data: [{ ...ledger, id: 'active' }], hasMore: true, nextCursor: 'active' }
  : { success: true, data: [
      { ...ledger, id: 'deleted', deletedAt: ledger.createdAt },
      { ...ledger, id: 'omitted', forecastCategory: 'OMITTED' },
      { ...ledger, id: 'won', status: 'WON', actualCloseDate: '2026-02-14T11:22:33.000Z' },
    ], hasMore: false, nextCursor: null };
ratesService.getConverter = async () => (amount) => ({
  baseAmount: amount, baseCurrency: 'USD', fxAsOf: null, resolved: true,
});
emit('active', 'created', 1, pipeline);
emit('active', 'archived', 2);
emit('deleted', 'created', 1, pipeline);
emit('omitted', 'created', 1, pipeline);
for (let run = 0; run < 2; run++) {
  assert.deepEqual(await rebuildDealBaseline(client, 'test', readPage), {
    dataset: 'deals', rebuilt: run === 0 ? 4 : 0, open: 1, closed: 1, orphaned: 0, mismatches: 0,
  });
}
await assertPipeline(['active'], '1000.00', '0.00');
const history = await reports.runReport('test', {
  dataset: 'deals', measures: [{ field: 'deal_id', agg: 'count', alias: 'activity' }],
});
assert.equal(history.rows[0].activity, 4);
emit('active', 'updated', 4, { ...pipeline, amount: 6000 });
emit('orphan', 'updated', 2, pipeline);
const conflicting = await rebuildDealBaseline(client, 'test', readPage);
assert.equal(conflicting.mismatches, 2);
assert.equal(conflicting.orphaned, 1);
await assertPipeline(['active'], '6000.00', '2400.00');
console.log('Verified paginated ledger recovery, repeated backfill and concurrent newer edits');
