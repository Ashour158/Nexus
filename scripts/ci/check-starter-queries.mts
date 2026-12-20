// From the checkout root run node --import tsx scripts/ci/check-starter-queries.mts
// Uses only the pinned local image and an ephemeral database, with no network.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { STARTER_TEMPLATES } from '../../apps/web/src/app/(dashboard)/analytics/reports/builder/starters.js';
import { compileDrillDown, compileReportSpec } from '../../services/analytics-service/src/services/query.compiler.js';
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
