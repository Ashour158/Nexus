import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { salesCalendar, ROLE_PERMISSIONS } from '@nexus/service-utils';
import { registerReportsRoutes } from '../routes/reports.routes.js';
import { readManagerReport, managerReport } from '../lib/manager-report.js';

afterEach(() => vi.unstubAllGlobals());
const row = {
  repId: 'a', repName: 'A', openPipeline: 125000, weighted: 75000, repCommit: 60000, submitted: true, adjustmentDelta: 10000, finalForecast: 70000, bestCase: 80000,
  quota: 100, quotaCurrency: 'EGP', actual: 145, attainment: 145,
  reason: null, excludedFx: { open: 0, won: 0 },
};
const ledger = {
  period: '2027-02', asOf: '2027-02-23T00:00:00Z', readAt: '2027-02-23T00:00:00Z', frozenAt: null,
  fxAsOf: '2027-02-22T00:00:00Z', baseCurrency: 'EGP', degradedReasons: [], crmAvailable: true,
  reps: [row, { ...row, repId: 'b', repName: 'B', quota: null, attainment: null }],
  unassigned: [{ ...row, repId: '', repName: 'Unassigned' }],
};

it('preserves three-decimal amounts when computing attainment', () => {
  const data = managerReport({ ...ledger, baseCurrency: 'KWD', reps: [
    { ...row, actual: 1.004, quota: 1, quotaCurrency: 'KWD', attainment: 100.4 },
  ] });
  expect(data.attainment).toBe(100.4);
});

it('reconciles distinct owners, excludes unassigned and unscored rows and exposes partial coverage', () => {
  const data = managerReport(ledger);
  expect(data.forecast[0]).toMatchObject({ pipeline: 125000, weighted: 75000, commit: 60000, adjustment: 10000, finalForecast: 70000 });
  expect(data).toMatchObject({ attainment: 145, population: { owners: 2, eligible: 1, excluded: 1 },
    bands: { onTrack: 1, behind: 0, atRisk: 0 }, coverage: 'complete' });
  const outage = managerReport({ ...ledger, asOf: null, crmAvailable: false, degradedReasons: ['CRM unavailable'],
    reps: [{ ...row, attainment: null, actual: null, openPipeline: null, weighted: null }] });
  expect(outage).toMatchObject({ attainment: null, coverage: 'partial', bands: { behind: 0 } });
  expect(() => managerReport({ ...ledger, reps: [row,row] })).toThrow('one row per owner');
  expect(() => managerReport({ ...ledger, reps: [{ totalPipeline: 125000, weightedPipeline: 75000 }] })).toThrow();
});

it('requires both team grants and forwards the caller without using general settings or a service token', async () => {
  const app = Fastify();
  let permissions: string[] = [];
  app.addHook('onRequest', async req => { Object.assign(req, { user: { tenantId: 'a', sub: 'u', permissions } }); });
  await registerReportsRoutes(app, { getManagerReport: readManagerReport } as never, {} as never);
  const fetcher = vi.fn(async () => Response.json({ success: true, data: ledger }));
  vi.stubGlobal('fetch', fetcher);
  const request = () => app.inject({ url: '/api/v1/reports/manager?period=2027-02', headers: { authorization: 'Bearer scoped' } });
  try {
    for (permissions of [ROLE_PERMISSIONS.SALES_REP!, ['settings:read'], ['reports:read','deals:read:own']]) {
      expect((await request()).statusCode).toBe(403);
    }
    expect(fetcher).not.toHaveBeenCalled();
    for (permissions of [ROLE_PERMISSIONS.SALES_MANAGER!, ['reports:read:team', 'deals:read:team'], ROLE_PERMISSIONS.ADMIN!]) {
      expect((await request()).statusCode).toBe(200);
    }
    expect(fetcher).toHaveBeenCalledWith(expect.stringContaining('periodKey=2027-02'), expect.objectContaining({
      headers: { authorization: 'Bearer scoped', 'x-tenant-id': 'a' },
    }));
  } finally { await app.close(); }
});

it('reports delayed projections, frozen cutoffs and excluded FX separately for attainment', () => {
  const input = { ...ledger, asOf:'2027-02-22T00:00:00Z',reps:[row] };
  expect(managerReport(input).attainmentBasis).toMatchObject({coverage:'partial',reason:expect.stringContaining('five minutes')});
  const locked = managerReport({...input,frozenAt:'2027-02-23T00:00:00Z'});
  expect(locked.attainmentBasis).toMatchObject({coverage:'complete',source:'Frozen forecast',included:1,total:1});
  expect(locked.attainment).toBe(145);
  const missing = managerReport({...ledger,reps:[{...row,actual:null,attainment:null,excludedFx:{open:2,won:1}}]});
  expect(missing.attainmentBasis).toMatchObject({coverage:'unavailable',excludedFx:1,included:0});
  expect(missing.excludedFx).toBe(3);
  expect(missing.attainment).toBeNull();
});

it('uses tenant-local dates for pace, skips holidays and preserves working minutes across weekends', () => {
  vi.stubEnv('CRM_SALES_CALENDARS', JSON.stringify({
    gulf: { timeZone: 'Asia/Riyadh', workingDays: [0,1,2,3,4], openHour: 9, closeHour: 17, holidays: ['2027-03-07'] },
    east: { timeZone: 'America/New_York', workingDays: [1,2,3,4,5], openHour: 9, closeHour: 17 },
  }));
  const cutoff = '2027-02-28T22:30:00Z';
  const period = { ...ledger, period: '2027-03', asOf: cutoff, readAt: cutoff };
  expect(managerReport(period, 'gulf').pace).toMatchObject({ elapsed: 1, total: 22, timeZone: 'Asia/Riyadh' });
  expect(managerReport(period, 'unconfigured').pace.elapsed).toBe(0);
  const start = new Date('2027-03-04T13:45:00Z');
  expect(salesCalendar('gulf').deadline(start, 30)).toEqual(new Date('2027-03-08T06:15:00Z'));
  expect(salesCalendar('unconfigured').deadline(start, 30)).toEqual(new Date('2027-03-04T14:15:00Z'));
  expect(salesCalendar('east').deadline(new Date('2027-03-12T21:45:00Z'), 30)).toEqual(new Date('2027-03-15T13:15:00Z'));
});

it('compares the same target to elapsed weekdays and disambiguates the coached owner', () => {
  const evaluate = (day: string) => managerReport({ ...ledger, period: '2027-03',
    asOf: '2027-03-' + day + 'T00:00:00Z', readAt: '2027-03-' + day + 'T00:00:00Z',
    reps: [row, { ...row, repId: 'other', actual: 20, attainment: 20, submitted: false }] });
  expect(evaluate('02').bands.onTrack).toBe(2);
  const late = evaluate('29');
  expect(late.pace).toMatchObject({ elapsed: 21, total: 23 });
  expect(late.bands.behind).toBe(1);
  expect(late.coaching).toMatchObject([{ repId: 'other' }]);
  expect(late.forecast[1]).toMatchObject({ commit: null, gap: 80 });
});
