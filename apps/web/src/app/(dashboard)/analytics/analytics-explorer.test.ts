import { describe, expect, it } from 'vitest';
import { countChart, startingDataset } from './analytics-explorer';
import { STARTER_TEMPLATES } from './reports/builder/starters';

describe('Analytics shortcuts', () => {
  it('starts with a dataset for the current role', () => {
    expect(startingDataset(['SUPPORT_AGENT'])).toBe('tickets');
    expect(startingDataset(['FINANCE'])).toBe('invoices');
    expect(startingDataset(['MARKETING'])).toBe('leads');
    expect(startingDataset(['SALES_REP'])).toBe('deals');
  });
  it.each(STARTER_TEMPLATES)('counts distinct business records for $dataset', template => {
    const spec = countChart(template.dataset);
    expect(spec?.dimensions).toEqual(template.dimensions);
    expect(spec?.perRecord).toBe(true);
    expect(spec?.measures).toEqual([{ field: template.measures.find(m => m.agg === 'count')?.field,
      agg: 'count', alias: 'record_count' }]);
  });
});
