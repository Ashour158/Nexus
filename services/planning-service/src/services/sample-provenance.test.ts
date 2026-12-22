import { it, expect } from 'vitest';
import { normalizeDealEvent } from './forecast-rollup.service.js';

it('ignores trusted samples and historic starter replays without hiding new deals via tags', () => {
  const payload = {id:'one', ownerId:'rep', amount:48000, status:'OPEN', currency:'USD',
    tags:['nexus:sample'], source:'nexus:sample', name:'Northwind renewal'};
  const read = (timestamp: string, patch: Record<string, unknown> = {}) =>
    normalizeDealEvent('deal.created','org',{ ...payload, ...patch },timestamp);
  expect(read('2026-12-21T14:00:00Z')).toBeNull();
  expect(read('2026-12-21T14:00:00Z',{source:'crm-service'})).toBeNull();
  expect(read('2026-12-21T14:00:00Z',{source:'crm-service',tags:[]})).not.toBeNull();
  expect(read('2026-12-22T12:00:00Z',{source:'crm-service'})).not.toBeNull();
  expect(read('2026-12-21T14:00:00Z',{name:'Customer'})).not.toBeNull();
  expect(read('2027-01-01T14:00:00Z')).not.toBeNull();
  expect(read('2027-01-01T14:00:00Z',{isWorkspaceSample:true})).toBeNull();
});
