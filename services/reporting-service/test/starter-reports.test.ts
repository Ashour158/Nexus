import { describe, expect, it } from 'vitest';
import { DATASETS } from '../../../apps/web/src/lib/bi-types.js';
import { STARTER_TEMPLATES, initialReportFields } from '../../../apps/web/src/app/(dashboard)/analytics/reports/builder/starters.js';
import { compileDrillDown, compileReportSpec } from '../../analytics-service/src/services/query.compiler.js';
import { validateReportSpec } from '../src/lib/report-spec.js';

describe('Report Studio starter contracts', () => {
  it('covers the six business datasets', () => {
    expect(STARTER_TEMPLATES.map((s) => s.dataset)).toEqual([
      'deals', 'invoices', 'quotes', 'leads', 'tickets', 'commissions',
    ]);
  });

  it.each(STARTER_TEMPLATES)('persists and compiles $dataset at record grain', (template) => {
    const saved = validateReportSpec({
      ...template,
      measures: template.measures.map(({ field, agg, alias }) => ({ field, agg, alias })),
    });
    expect(saved.errors).toEqual([]);
    expect(saved.spec?.perRecord).toBe(true);
    const key = template.measures.find((m) => m.agg === 'count')!.field;
    for (const compile of [compileReportSpec, compileDrillDown]) {
      const { sql, params } = compile(saved.spec, 'first-tenant');
      expect(params).toMatchObject({ tenantId: 'first-tenant' });
      expect(sql).toContain(`WHERE e.tenant_id = {tenantId:String} AND e.${key} != ''`);
      expect(sql).toContain(`GROUP BY e.tenant_id, e.${key}`);
      expect(sql).not.toContain('first-tenant');
      const order = template.dataset === 'deals' ? 'tuple(e.deal_version, e.is_baseline,'
        : template.dataset === 'quotes' ? 'tuple(e.ledger_ms, e.ledger_us, e.occurred_at,'
        : ['leads', 'invoices'].includes(template.dataset)
          ? 'tuple(greatest(toUnixTimestamp64Milli(e.occurred_at), e.ledger_ms), e.ledger_ms, e.occurred_at,'
          : 'tuple(e.occurred_at,';
      expect(sql).toContain(order);
      expect(sql).not.toContain('event_id');
      if (template.measures.some(m => m.agg === 'sum')) {
        expect(sql).toContain('argMaxIf(e.base_amount,');
        expect(sql).toContain('argMaxIf(e.base_currency,');
      }
      expect(compile(saved.spec, 'second-tenant').params.tenantId).toBe('second-tenant');
      switch (template.dataset) {
        case 'deals':
          expect(sql).toContain("e.event_type IN ('deal.created', 'deal.updated') OR (e.event_type = 'deal.restored'");
          expect(sql).toContain("e.event_type != ''");
          expect(sql).toContain("IN ('deal.created', 'deal.reopened', 'deal.restored')");
          expect(sql).toContain("IN ('', 'PIPELINE', 'BEST_CASE', 'COMMIT')");
          expect(sql).toContain("IN ('', 'OPEN')");
          expect(sql).toContain('argMaxIf(e.stage_id');
          break;
        case 'invoices':
          expect(sql).toContain("e.event_type = 'invoice.sent') AS total");
          expect(sql).toContain("(e.event_type = 'invoice.created' OR e.ledger_ms > 0)) AS currency");
          expect(sql).not.toContain('invoice.paid');
          break;
        case 'tickets':
          expect(sql).toContain("e.priority != '') AS priority");
          break;
        case 'leads':
          expect(template.description).toContain('current source');
          expect(sql).toContain('argMaxIf(e.source');
          expect(sql).toContain("e.source != '') AS source");
          expect(sql).toContain('argMinIf(e.occurred_at');
          break;
        case 'quotes':
          expect(template.dimensions).toEqual([{ field: 'status' }]);
          expect(template.description).toContain('Current quote value');
          expect(sql).toContain('argMaxIf(e.status');
          expect(sql).toContain("e.status != '') AS status");
          expect(sql).toContain('e.ledger_ms > 0)) AS total');
          expect(sql).toContain("HAVING argMax(e.event_type, tuple(e.ledger_ms, e.ledger_us,");
          expect(sql).toContain("!= 'quote.archived_snapshot'");
          break;
        case 'commissions':
          expect(sql).toContain("e.event_type = 'commission.calculated') AS amount");
          break;
      }
    }
  });

  it('applies filters after selecting a record and keeps event reports unchanged', () => {
    const base = { dataset: 'tickets', dimensions: [{ field: 'priority' }],
      filters: [{ field: 'priority', op: 'eq', value: 'HIGH' }] };
    const { sql } = compileReportSpec({ ...base, perRecord: true }, 'tenant');
    expect(sql.indexOf('priority = {')).toBeGreaterThan(sql.indexOf('GROUP BY e.tenant_id, e.ticket_id'));
    expect(compileReportSpec(base, 'tenant').sql).not.toContain('argMaxIf');
    expect(validateReportSpec({ ...base, perRecord: 'true' }).valid).toBe(false);
  });
});

describe('New report defaults', () => {
  it.each(DATASETS)('can run $label without picking any fields', ({ value: dataset }) => {
    const { dimensions, measures } = initialReportFields(dataset);
    const draft = validateReportSpec({ dataset, dimensions,
      measures: measures.map(({ field, agg, alias }) => ({ field, agg, alias })),
      filters: [], limit: 200 });
    expect(draft.errors).toEqual([]);
    const result = compileReportSpec(draft.spec, 'test-tenant');
    expect(result.params).toMatchObject({ tenantId: 'test-tenant' });
    if (dataset === 'activities') {
      expect(dimensions).toEqual([{ field: 'activity_type' }]);
      expect(measures).toMatchObject([{ field: 'activity_id', agg: 'count_distinct', alias: 'activity_count' }]);
      expect(result.sql).toContain('activity_type');
    }
  });
});
