import { describe, it, expect } from 'vitest';
import { buildIndexFilter, buildIndexSort, assertSortable, escapeMeiliValue, FilterQuerySchema } from '../services/search-service/src/lib/search-filters.js';
import { DEALS_INDEX } from '../services/search-service/src/indexes/deals.index.js';
import { CONTACTS_INDEX } from '../services/search-service/src/indexes/contacts.index.js';
import { addSearchMeta } from '../services/search-service/src/indexes/doc-meta.js';

describe('filters', () => {
  it('tenant-only default', () => {
    const f = FilterQuerySchema.parse({});
    expect(buildIndexFilter(DEALS_INDEX, 'tenant_1', f)).toBe("tenantId = 'tenant_1'");
  });
  it('escapes tenant', () => {
    expect(escapeMeiliValue("t'x\y")).toBe("t\'x\\y");
  });
  it('applies status+stage to deals, ANDed with tenant', () => {
    const f = FilterQuerySchema.parse({ status: 'OPEN', stage: 'stg1' });
    expect(buildIndexFilter(DEALS_INDEX, 'T', f)).toBe("tenantId = 'T' AND status = 'OPEN' AND stageId = 'stg1'");
  });
  it('ignores unsupported filter on contacts (no status field)', () => {
    const f = FilterQuerySchema.parse({ status: 'OPEN' });
    expect(buildIndexFilter(CONTACTS_INDEX, 'T', f)).toBe("tenantId = 'T'");
  });
  it('date range → numeric createdAtTs on deals', () => {
    const f = FilterQuerySchema.parse({ createdFrom: '2026-01-01T00:00:00.000Z' });
    const ms = Date.parse('2026-01-01T00:00:00.000Z');
    expect(buildIndexFilter(DEALS_INDEX, 'T', f)).toBe(`tenantId = 'T' AND createdAtTs >= ${ms}`);
  });
  it('sort valid on deals', () => {
    expect(buildIndexSort(DEALS_INDEX, 'amount', 'desc')).toEqual(['amount:desc']);
    expect(buildIndexSort(CONTACTS_INDEX, 'amount', 'desc')).toBeUndefined();
    expect(buildIndexSort(DEALS_INDEX, undefined, 'asc')).toBeUndefined();
  });
  it('assertSortable throws on invalid', () => {
    expect(() => assertSortable('bogus', [DEALS_INDEX])).toThrow();
    expect(() => assertSortable('amount', [DEALS_INDEX])).not.toThrow();
    expect(() => assertSortable(undefined)).not.toThrow();
  });
  it('addSearchMeta derives ts', () => {
    const d = addSearchMeta({ id: '1', createdAt: '2026-01-01T00:00:00.000Z' });
    expect(d.createdAtTs).toBe(Date.parse('2026-01-01T00:00:00.000Z'));
  });
});
