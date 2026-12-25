import { afterEach, expect, it, vi } from 'vitest';
import { registerForecastOverrideRoutes } from '../routes/forecast-override.routes.js';

afterEach(() => { vi.unstubAllGlobals(); });

it('preserves submitted categories through a manager override and reports unavailable attainment until CRM currency recovers', async () => {
  const handlers = new Map<string, any>();
  const route = (url: string, _opts: unknown, handle: unknown) => handlers.set(url, handle);
  const categories = { bestCaseAmount: '600', pipelineAmount: '750', submittedAt: '2026-12-01T00:00:00Z' };
  const submissions = [{ ownerId: 'a', commitAmount: '300', ...categories }, { ownerId: 'b', commitAmount: '100', ...categories }];
  let override: any;
  await registerForecastOverrideRoutes({ get: route, put: route, delete: route, post: route } as never, {
    $transaction(fn: (tx: unknown) => unknown) { return fn(this); },
    $executeRaw: vi.fn(),
    forecastReview: { create: vi.fn() },
    forecastFreeze: { findFirst: async () => null },
    quota: { findMany: async () => [] },
    forecastSubmission: { findFirst: async () => submissions[0], findMany: async () => submissions },
    forecastOverride: {
      findFirst: async () => null,
      upsert: async ({ create }: any) => { override = create; return create; },
      findMany: async () => [override],
    },
    quotaPlan: { findFirst: async () => ({ currency: 'EGP', targets: [{ ownerId: 'a', targetValue: '500' }] }) },
  } as never);
  const query = { periodKey: '2099-Q1' };
  const request = { user: { tenantId: 'tenant', sub: 'mgr', roles: ['ADMIN'], permissions: ['*'] }, headers: {}, query,
    body: { ...query, repId: 'a', managerOverride: 450, note: 'Renewal confirmed', adjustedBy: 'fake', originalValue: 9 } };
  const reply = { send: (v: any) => v.data };
  await handlers.get('/api/v1/forecast-overrides')(request, reply);
  expect(override.managerId).toBe('mgr');
  expect(String(override.originalValue)).toBe('300');

  let available = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url.includes('org-chart') ? { data: [] } : {
    data: submissions.map(s => ({ ...s, ownerName: s.ownerId, weighted: 999, closed: 250 })),
    baseCurrency: available ? 'EGP' : null,
  })));
  const summary = handlers.get('/api/v1/forecast-overrides/team-summary');
  const outage = await summary(request, reply);
  expect(outage.totals).toEqual({ repTotal: 400, managerTotal: 550 });
  expect(outage.reps[0]).toMatchObject({
    repCommit: 300, bestCase: 600, pipeline: 750, submittedAt: categories.submittedAt, attainment: null,
  });
  available = true;
  const recovered = await summary(request, reply);
  expect(recovered.reps[0].attainment).toBe(50);
});

it('restricts both submitted and frozen commitments to whole-owner CRM access', async () => {
  const { readLedger } = await import('../services/forecast-ledger.js');
  const jwt = { tenantId: 'tenant', sub: 'viewer', roles: ['FINANCE'], permissions: ['deals:read', 'reports:read'] };
  const chart = [{userId:'viewer'}, {userId:'hidden'}];
  const reps = [{repId:'hidden',repCommit:980,finalForecast:980}];
  let frozen = false;
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.includes('org-chart') ? {data:chart} :
    {data:[], scopedOwners:['viewer'], baseCurrency:'USD', asOf:new Date().toISOString()}));
  const db = {
    forecastFreeze: {findFirst: async () => frozen ? {ledger:{chart,reps,unassigned:[]}} : null},
    quota: {findMany:async () => []}, forecastOverride:{findMany:async () => []},
    forecastSubmission: {findMany:async () => [{ownerId:'hidden', commitAmount:980}]},
  };
  for (frozen of [false,true]) {
    const ledger = await readLedger(db as never, jwt as never, '2026-01', 'Bearer test');
    expect(ledger.reps).toEqual([]);
    expect(ledger.totals.repTotal).toBe(0);
  }
});
