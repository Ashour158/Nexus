import { expect, it } from 'vitest';
import { buildIndexFilter, FilterQuerySchema } from '../lib/search-filters.js';

it('enforces published-only knowledge results even when a caller selects drafts', () => {
  const filter = buildIndexFilter('kb_articles', 'tenant', FilterQuerySchema.parse({status:'DRAFT'}));
  expect(filter).toContain("tenantId = 'tenant' AND status = 'PUBLISHED'");
  expect(buildIndexFilter('deals', 'tenant', FilterQuerySchema.parse({}))).not.toContain('PUBLISHED');
});
