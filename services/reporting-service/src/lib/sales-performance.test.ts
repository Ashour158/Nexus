import { afterEach, it, expect, vi } from 'vitest';
import { readSalesPerformance, salesPerformance } from './sales-performance.js';

afterEach(() => { vi.unstubAllGlobals(); });
const rows = [
  { id: '1', ownerId: 'a', status: 'WON', currency: 'EGP', createdAt: '2025-10-02', actualCloseDate: '2026-12-10', amount: '470000' },
  { id: '2', ownerId: 'b', status: 'WON', currency: 'USD', actualCloseDate: '2026-12-11', amount: 2500 },
  { id: '3', ownerId: 'b', status: 'OPEN', currency: 'USD', amount: null },
];
it('uses actual close dates for wins and excludes undated deals from date ranges', () => {
  expect(salesPerformance(rows, { dateFrom: '2026-12-10', dateTo: '2026-12-10' })).toMatchObject({ wonAmount: 470000, totalDeals: 1 });
  expect(salesPerformance(rows, { user: 'b', dateTo: '2026-12-11' })).toMatchObject({ wonAmount: 2500, totalDeals: 1 });
  expect(salesPerformance(rows, { dateFrom: '2027-01-01' }).performance).toEqual([]);
});
it('never returns a combined total for mixed or masked data', () => {
  expect(salesPerformance(rows).totals).toMatchObject([{ currency: 'EGP', wonAmount: 470000 }, { currency: 'USD', wonAmount: 2500 }]);
  expect(salesPerformance(rows).totalRevenue).toBeUndefined();
  expect(salesPerformance(rows, { user: 'b' }).totalRevenue).toBeUndefined();
});
it('propagates caller scope and refuses partial, denied or unavailable data', async () => {
  const send = vi.fn().mockResolvedValueOnce(Response.json({ data: { data: rows, total: 10 } }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', send);
  const load = () => readSalesPerformance('t', 'Bearer test', {});
  await expect(load()).rejects.toThrow('Incomplete');
  await expect(load()).rejects.toMatchObject({ status: 403 });
  expect(send.mock.calls[0][1].headers).toEqual({ authorization: 'Bearer test', 'x-tenant-id': 't' });
  expect(send).toHaveBeenCalledTimes(2);
});

it('reports native currency coverage and incomplete weighted inputs per tile', () => {
  const data=salesPerformance([
    { id:'a',status:'OPEN',amount:100,currency:'USD',expectedCloseDate:'2026-12-03' },
    { id:'b',status:'WON',amount:null,currency:'USD',actualCloseDate:'2026-12-05' },
  ],{dateFrom:'2026-12-01',dateTo:'2026-12-31'});
  expect(data.tiles.won).toMatchObject({excludedFx:0,included:0,total:1,coverage:'unavailable',reason:'Missing amount or currency'});
  expect(data.tiles.weighted).toMatchObject({included:0,reason:'Probability unavailable',period:'2026-12-01 – 2026-12-31'});
  expect(data.tiles.pipeline).toMatchObject({included:1,total:1,coverage:'complete'});
  expect(data.totals[0]?.weightedPipeline).toBeNull();
  expect(data.tiles.winRate.included).toBe(1);
});
