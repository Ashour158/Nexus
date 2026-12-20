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
const setup = schema + ';\nINSERT INTO deal_events FORMAT JSONEachRow\n' +
  fixtures.map(row => JSON.stringify(row)).join(' ') + '\n;\n';
const client = {
  async query({ query, query_params }: { query: string; query_params: Record<string, string> }) {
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
assert.equal(forecast.forecastByMonth.every(row => row.month.length === 7), true);
assert.equal(forecast.forecastByMonth.some(row => row.month === timestamp(2).slice(0, 7)), true);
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
