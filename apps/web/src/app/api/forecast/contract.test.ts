// @vitest-environment node
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from './history/route';
import { GET as getTeam } from './team/route';
import { GET as getDeals } from './deals/route';
import { POST } from './submit/route';

const headers = { authorization: 'Bearer signed-in', 'x-tenant-id': 'org' };
const form = { weekOf: '2026-Q4', notes: null, commitAmount: 10.5, bestCaseAmount: 20, pipelineAmount: 30 };
const saved = {
  id: 'saved-id', tenantId: 'org', ownerId: 'real-owner', period: form.weekOf,
  commitAmount: '10.50', bestCaseAmount: '20.00', pipelineAmount: '30.00',
  submittedAt: '2026-12-01T10:00:00.000Z', commentary: null,
};
const api = vi.fn();
const submit = (input: unknown, h: HeadersInit = headers) => POST(new NextRequest('http://test/api/forecast/submit', {
  method: 'POST', headers: h, body: JSON.stringify(input),
}));
const history = (h: HeadersInit = headers) => GET(new NextRequest('http://test/api/forecast/history?period=2026-Q4', { headers: h }));
const ok = (data: unknown) => Response.json({ success: true, data });

beforeEach(() => {
  api.mockReset();
  vi.stubGlobal('fetch', api);
  vi.stubEnv('PLANNING_SERVICE_URL', 'http://planning.test/api/v1/');
  vi.stubEnv('CRM_SERVICE_URL', 'http://crm.test');
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('Forecast proxies', () => {
  it('preserves the current UI payload and returns only the receipt from Planning', async () => {
    api.mockResolvedValueOnce(ok(saved));
    const response = await submit(form, { ...headers, 'x-user-id': 'unverified' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: saved.id, tenantId: saved.tenantId, userId: saved.ownerId, submittedAt: saved.submittedAt,
      weekOf: form.weekOf, notes: null, commit: 10.5, bestCase: 20, pipeline: 30,
    });
    const [url, options] = api.mock.calls[0]!;
    expect(url).toBe('http://planning.test/api/v1/forecasts');
    expect(options.headers).toEqual({
      Authorization: headers.authorization, 'x-tenant-id': 'org', 'Content-Type': 'application/json',
    });
    expect(JSON.parse(options.body)).toEqual({ period: form.weekOf, commitAmount: 10.5, bestCaseAmount: 20, pipelineAmount: 30 });
  });

  it('supports a cookie-forwarded bearer alone, string commentary, and explicit zero', async () => {
    api.mockResolvedValueOnce(ok({ ...saved, commentary: 'Review', commitAmount: '0' }));
    const result = await submit({ ...form, notes: 'Review', commitAmount: 0 }, { authorization: 'Bearer session' });
    expect(result.status).toBe(200);
    expect(api.mock.calls[0]![1].headers).not.toHaveProperty('x-tenant-id');
    expect(JSON.parse(api.mock.calls[0]![1].body)).toMatchObject({ commentary: 'Review', commitAmount: 0 });
  });

  it('does not call upstream for missing credentials or incomplete inputs', async () => {
    expect((await history({})).status).toBe(401);
    expect((await submit(form, {})).status).toBe(401);
    for (const invalid of [null, { weekOf: '2026' }, { ...form, commitAmount: null },
      { ...form, pipelineAmount: -1 }, { ...form, weekOf: '2026-Q8' }, { ...form, bestCaseAmount: '' }]) {
      expect((await submit(invalid)).status).toBe(400);
    }
    expect(api).not.toHaveBeenCalled();
  });

  it('preserves upstream denials, rejects missing or inconsistent receipts and hides transport details', async () => {
    api.mockResolvedValueOnce(new Response('private', { status: 403 }));
    expect((await submit(form)).status).toBe(403);
    for (const row of [null, {}, { ...saved, id: '' }, { ...saved, tenantId: 'other' },
      { ...saved, period: '2025' }, { ...saved, submittedAt: 'invalid' }, { ...saved, commitAmount: '0' }]) {
      api.mockResolvedValueOnce(ok(row));
      expect((await submit(form)).status).toBe(502);
    }
    api.mockRejectedValueOnce(new Error('transport secrets'));
    const error = await submit(form);
    expect(error.status).toBe(502);
    expect(await error.text()).not.toContain('secrets');
  });

  it('returns numeric history with its original time and rejects partial rows instead of showing an empty list', async () => {
    api.mockResolvedValueOnce(ok([saved]));
    expect(await (await history()).json()).toMatchObject([{ id: saved.id, commit: 10.5, submittedAt: saved.submittedAt }]);
    expect(api.mock.calls[0]![0]).toBe('http://planning.test/api/v1/forecasts?period=2026-Q4');
    api.mockResolvedValueOnce(ok([]));
    expect(await (await history()).json()).toEqual([]);
    for (const invalid of [[saved, {}], [{ ...saved, tenantId: 'other' }], [{ ...saved, period: '2025' }], null]) {
      api.mockResolvedValueOnce(ok(invalid));
      expect((await history()).status).toBe(502);
    }
  });

  it('does not submit a partial deal rollup, including when a selected record is denied', async () => {
    const input = { weekOf: form.weekOf, dealCategories: { a: 'commit', b: 'best_case' } };
    const deal = { id: 'a', amount: 10.5, currency: 'EGP', tenantId: 'org' };
    for (const [response, expected] of [
      [new Response(null, { status: 403 }), 403], [ok(null), 502], [ok({ ...deal, id: 'b', amount: null }), 502],
      [ok({ ...deal, id: 'b', currency: 'USD' }), 400],
    ] as const) {
      api.mockResolvedValueOnce(ok(deal)).mockResolvedValueOnce(response);
      expect((await submit(input)).status).toBe(expected);
    }
    expect(api.mock.calls.every(([url]) => url.startsWith('http://crm.test/api/v1/deals/'))).toBe(true);
  });

  it('includes all three legacy categories in the cumulative forecast', async () => {
    const input = { weekOf: form.weekOf, dealCategories: { a: 'commit', b: 'best_case', c: 'pipeline' } };
    for (const [id, amount] of [['a', '10.5'], ['b', '9.5'], ['c', '10']]) {
      api.mockResolvedValueOnce(ok({ id, amount, currency: 'EGP', tenantId: 'org' }));
    }
    api.mockResolvedValueOnce(ok(saved));
    expect((await submit(input)).status).toBe(200);
    expect(JSON.parse(api.mock.calls[3]![1].body)).toEqual({ period: form.weekOf, commitAmount: 10.5, bestCaseAmount: 20, pipelineAmount: 30 });
  });
});

describe('Forecast reads', () => {
  const request = (suffix: string) => new NextRequest('http://test/api/forecast/' + suffix, { headers });
  const rep = { repId: 'sales', repName: 'Sales', quota: null, repCommit: 800, bestCase: 900, pipeline: 1000,
    submitted: true, submittedAt: saved.submittedAt };
  it('reads real team-summary categories and filters before paging', async () => {
    api.mockResolvedValueOnce(ok({ reps: [{ ...rep, repId: 'other' }, rep] }));
    const response = await getTeam(request('team?ownerId=sales&period=2026-Q4&limit=1'));
    expect(await response.json()).toEqual([{ userId: 'sales', name: 'Sales', quota: null, commit: 800,
      bestCase: 900, pipeline: 1000, submitted: true, submittedAt: saved.submittedAt }]);
    expect(api.mock.calls[0][0]).toBe('http://planning.test/api/v1/forecast-overrides/team-summary?periodKey=2026-Q4');
  });

  it('requests a scoped CRM page and rejects mismatched rows', async () => {
    const row = { tenantId: 'org', id: 'deal', ownerId: 'sales', status: 'OPEN', amount: '1200' };
    const page = { page: 2, hasNextPage: true, data: [row] };
    api.mockResolvedValueOnce(ok(page)).mockResolvedValueOnce(ok({ ...page, data: [{ ...row, ownerId: 'other' }] }));
    const req = request('deals?ownerId=sales&period=2026-Q4&page=2&limit=1');
    const response = await getDeals(req);
    expect(await response.json()).toEqual([row]);
    expect(response.headers.get('X-Has-Next-Page')).toBe('true');
    const url = new URL(api.mock.calls[0][0]);
    expect(url.pathname).toBe('/api/v1/deals');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      status: 'OPEN', ownerId: 'sales', forecastPeriod: '2026-Q4', page: '2', limit: '1',
    });
    expect((await getDeals(req)).status).toBe(502);
  });

  it.each([getTeam, getDeals])('rejects denied and malformed responses instead of returning empty reports', async handler => {
    api.mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(ok(null));
    expect((await handler(request('read?period=2026-Q4'))).status).toBe(403);
    expect((await handler(request('read?period=2026-Q4'))).status).toBe(502);
    expect((await handler(request('read?period=invalid'))).status).toBe(400);
  });
});
