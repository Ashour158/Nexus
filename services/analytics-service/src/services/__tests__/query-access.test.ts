import { expect, it, vi } from 'vitest';
import type { JwtPayload } from '@nexus/shared-types';
import { requireDatasetAccess, scopeActivityReport } from '../../routes/query.routes.js';
import { createQueryAnalyticsService } from '../query.analytics.js';
import { ratesService } from '../rates.service.js';

it('requires tenant-wide access to both the base and joined datasets', () => {
  const check = (...permissions: string[]) => requireDatasetAccess(
    { permissions } as JwtPayload, { dataset: 'revenue', joins: [{ dataset: 'accounts' }] }
  );
  expect(() => check('analytics:read')).toThrow();
  expect(() => check('deals:read:own', 'accounts:read')).toThrow();
  expect(() => check('deals:read', 'accounts:read:team')).toThrow();
  expect(() => check('deals:read', 'accounts:*')).not.toThrow();
});

it('enforces resource ceilings on both aggregate and detail queries', async () => {
  const query = vi.fn().mockResolvedValue({ json: async () => [] });
  const service = createQueryAnalyticsService({ query } as never);
  await service.runReport('tenant', { dataset: 'tickets', dimensions: [{ field: 'priority' }] });
  await service.runDrillDown('tenant', { dataset: 'tickets' });
  for (const [options] of query.mock.calls) {
    expect(options.clickhouse_settings).toMatchObject({
      max_execution_time: 10, max_rows_to_read: '5000000', max_memory_usage: '268435456',
      read_overflow_mode: 'throw', result_overflow_mode: 'throw',
    });
  }
});

it('refuses incomplete monetary results when the exchange rate is missing', async () => {
  const snapshot = vi.spyOn(ratesService, 'snapshot').mockResolvedValue({
    baseCurrency: 'EGP', fetchedAt: Date.now(), toBase: {},
  });
  const query = vi.fn().mockRejectedValue(new Error('REPORT_MISSING_RATE'));
  try {
    await expect(createQueryAnalyticsService({ query } as never).runReport('tenant', {
      dataset: 'deals', perRecord: true, measures: [{ field: 'amount', agg: 'sum' }],
    })).rejects.toThrow('exchange rate is missing');
    expect(query.mock.calls[0][0].query).toContain('throwIf(isNull(');
  } finally {
    snapshot.mockRestore();
  }
});

it('binds native deal totals to a single currency without requiring conversion', async () => {
  const query = vi.fn().mockResolvedValue({ json: async () => [{ total: '19500' }] });
  const engine = createQueryAnalyticsService({ query } as never);
  const spec = { dataset: 'deals', perRecord: true, nativeCurrency: 'EGP', measures: [{field: 'amount', agg: 'sum', alias:'total'}] };
  expect(await engine.runReport('tenant',spec)).toMatchObject({baseCurrency:'EGP',rows:[{total:19500}]});
  const sent = query.mock.calls[0][0];
  expect(sent.query).toContain('currency = {nativeCurrency:String}');
  expect(sent.query).toContain('sum(amount)');
  expect(sent.query_params).toMatchObject({tenantId:'tenant',nativeCurrency:'EGP'});
  await expect(engine.runReport('tenant',{...spec,nativeCurrency:'ANYTHING'})).rejects.toThrow('Native reports');
  expect(query).toHaveBeenCalledTimes(1);
});

it('sums only issued invoices in a selected native currency without FX', async () => {
  const query = vi.fn().mockResolvedValue({json: async () => [{ invoiced_total: '125.123' }] });
  const engine = createQueryAnalyticsService({ query } as never);
  const spec = {dataset:'invoices',perRecord:true,nativeCurrency:'KWD',measures:[{field:'total',agg:'sum',alias:'invoiced_total'}]};
  expect(await engine.runReport('tenant',spec)).toMatchObject({baseCurrency:'KWD',rows:[{invoiced_total:125.123}]});
  const sent=query.mock.calls[0][0];
  expect(sent.query).toContain('currency = {nativeCurrency:String}');
  expect(sent.query).toContain("invoice.sent");
  expect(sent.query).toContain("sum(total)");
  expect(sent.query_params.nativeCurrency).toBe('KWD');
});

it('denies unscoped legacy read-only deal and revenue queries', () => {
  for (const dataset of ['deals','revenue']) {
    expect(()=>requireDatasetAccess({roles:['READ_ONLY'],permissions:['deals:read']} as JwtPayload,{dataset})).toThrow();
  }
});

it('recovers the immutable invoice currency from creation for legacy issuance history', async () => {
  const query = vi.fn().mockResolvedValue({ json: async () => [] });
  const service = createQueryAnalyticsService({ query } as never);
  const spec = {
    dataset: 'invoices', nativeCurrency: 'AED', perRecord: false,
    measures: [{ field: 'total', agg: 'sum' }], filters: [{ field: 'event_type', op: 'eq', value: 'invoice.sent' }],
  };
  await service.runReport('tenant', spec);
  const { query: sql, query_params: params } = query.mock.calls[0][0];
  expect(sql).toContain("argMaxIf(e.currency, e.occurred_at, e.event_type = 'invoice.created')");
  expect(sql).toContain('OVER (PARTITION BY e.tenant_id, e.invoice_id) AS currency');
  expect(sql).toContain('WHERE e.tenant_id = {tenantId:String}');
  expect(sql).toContain('currency = {nativeCurrency:String}');
  expect(params).toMatchObject({ nativeCurrency: 'AED', tenantId: 'tenant' });
});

it('adds owner scope alongside the selected filters for staff activity reports', () => {
  const jwt = { sub:'agent', roles:['SALES_REP'], permissions:['activities:read'] } as unknown as JwtPayload;
  const filter = {field:'activity_type', op:'eq', value:'CALL'};
  const report = { dataset:'activities', filters:[filter] };
  scopeActivityReport(jwt, report);
  expect(report.filters).toEqual([filter,{field:'owner_id',op:'eq',value:'agent'}]);
  expect(() => scopeActivityReport(jwt,{dataset:'accounts',joins:[{dataset:'activities'}]})).toThrow();
  const admin = { dataset:'activities', filters:[] };
  scopeActivityReport({...jwt,roles:['ADMIN']}, admin);
  expect(admin.filters).toEqual([]);
});

it('sums one row per non-cancelled order using the selected currency and original precision', async () => {
  const query = vi.fn().mockResolvedValue({ json: async () => [{ order_total: '125.123' }] });
  const engine = createQueryAnalyticsService({ query } as never);
  const spec = { dataset: 'orders', perRecord: true, nativeCurrency: 'KWD',
    measures: [{ field: 'total', agg: 'sum', alias: 'order_total' }] };
  expect(await engine.runReport('tenant', spec)).toMatchObject({ baseCurrency: 'KWD', rows: [{ order_total: 125.123 }] });
  const sent = query.mock.calls[0][0];
  expect(sent.query).toContain('GROUP BY tenant_id, order_id');
  expect(sent.query).toContain("status != 'CANCELLED'");
  expect(sent.query).toContain('currency = {nativeCurrency:String}');
  expect(sent.query_params).toMatchObject({ tenantId: 'tenant', nativeCurrency: 'KWD' });
});
