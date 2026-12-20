import { afterEach, expect, it, vi } from 'vitest';
import { registerForecastOverrideRoutes } from '../routes/forecast-override.routes.js';

afterEach(() => { vi.unstubAllGlobals(); });

it('preserves submitted categories through a manager override and reports unavailable attainment until analytics recovers', async () => {
  const handlers = new Map<string, any>();
  const route = (url: string, _opts: unknown, handle: unknown) => handlers.set(url, handle);
  const categories = { bestCaseAmount: '600', pipelineAmount: '750', submittedAt: '2026-12-01T00:00:00Z' };
  const submissions = [{ ownerId: 'a', commitAmount: '300', ...categories }, { ownerId: 'b', commitAmount: '100', ...categories }];
  let override: any;
  await registerForecastOverrideRoutes({ get: route, put: route, delete: route } as never, {
    forecastSubmission: { findFirst: async () => submissions[0], findMany: async () => submissions },
    forecastOverride: {
      findFirst: async () => null,
      upsert: async ({ create }: any) => { override = create; return create; },
      findMany: async () => [override],
    },
    quotaPlan: { findFirst: async () => ({ currency: 'EGP', targets: [{ ownerId: 'a', targetValue: '500' }] }) },
  } as never);
  const query = { periodKey: '2099-Q1' };
  const request = { user: { tenantId: 'tenant', sub: 'mgr', roles: ['ADMIN'] }, headers: {}, query,
    body: { ...query, repId: 'a', managerOverride: 450, adjustedBy: 'fake', originalValue: 9 } };
  const reply = { send: (v: any) => v.data };
  await handlers.get('/api/v1/forecast-overrides')(request, reply);
  expect(override.managerId).toBe('mgr');
  expect(String(override.originalValue)).toBe('300');

  const crm = { ok: true, json: async () => ({ data: submissions.map(s => ({ ...s, ownerName: s.ownerId, weightedValue: 999 })) }) };
  const analytics = { ok: true, json: async () => ({ data: [{ ownerId: 'a', totalRevenue: '250', baseCurrency: 'EGP' }] }) };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(crm).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(crm).mockResolvedValueOnce(analytics));
  const summary = handlers.get('/api/v1/forecast-overrides/team-summary');
  const outage = await summary(request, reply);
  expect(outage.totals).toEqual({ repTotal: 400, managerTotal: 550 });
  expect(outage.reps[0]).toMatchObject({
    repCommit: 300, bestCase: 600, pipeline: 750, submittedAt: categories.submittedAt, attainment: null,
  });
  const recovered = await summary(request, reply);
  expect(recovered.reps[0].attainment).toBe(50);
});
