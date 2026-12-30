import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { registerBiRoutes } from '../src/routes/bi.routes.js';
import { runDueSchedules } from '../src/lib/schedule-runner.js';

const tenantId = 't';
const path = '/api/v1/bi/dashboards/d';
const owner = { sub: 'owner', tenantId, email: 'owner@example.org', roles: ['MANAGER'],
  permissions: ['analytics:*', 'deals:read:all', 'leads:read:all'] };
const widgets = ['deals','leads'].map((dataset, index) => ({
  tenantId, title: 'Items/total', id: String(index), dashboardId: 'd',
  spec: { dataset, measures: [{ field: 'id', agg: 'count' }], filters: [{ field: 'stage', op: 'eq', value: 'Open' }] },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function setup() {
  const actor = { ...owner };
  const dashboard = { tenantId, id: 'd', widgets, name: 'Team', isShared: true, ownerId: owner.sub, scheduleEmail: owner.email };
  const noDue = { findMany: async () => [] };
  const db = {
    $queryRaw: async () => [{ tenant_id: tenantId }],
    $transaction: async (fn: Function) => fn(db),
    reportSchedule: noDue, biReportSchedule: noDue, definitionReportSchedule: noDue,
    reportAuditLog: { create: vi.fn() },
    biDashboard: {
      findFirst: vi.fn(async ({ where }) => where.tenantId === tenantId && (!where.ownerId || where.ownerId === owner.sub) ? dashboard : null),
      update: vi.fn(async ({ data }) => Object.assign(dashboard, data)),
      findMany: async () => [dashboard],
      updateMany: vi.fn(),
    },
    biDashboardWidget: {
      findMany: async () => widgets,
      findFirst: async () => widgets[0],
      update: vi.fn(async ({ data }) => data),
      updateMany: vi.fn(async ({ where }) => ({ count: widgets.some(w => w.id === where.id) ? 1 : 0 })),
    },
  };
  const api = Fastify();
  api.addHook('onRequest', async req => { Object.assign(req, { user: actor }); });
  await registerBiRoutes(api, db as never);
  return { api, actor, db };
}

it('guards shared dashboards and checks resize, reordering and missing widgets', async () => {
  const { api, actor, db } = await setup();
  try {
    const reorder = (order: unknown[]) => api.inject({ method: 'PUT', url: path + '/widgets/reorder', payload: { order } });
    const resize = (w: number) => api.inject({ method: 'PATCH', url: path + '/widgets/0', payload: { position: { w } } });
    const order = [{ id: '1', sortOrder: 0 }, { id: '0', sortOrder: 1 }];
    const updatedAt = '2026-01-20T08:00:00.000Z';
    expect((await api.inject({ method: 'PATCH', url: path + '/widgets/0', payload: { updatedAt, position: { w: 6 } } })).statusCode).toBe(200);
    expect(db.biDashboardWidget.update).toHaveBeenCalledWith({
      where: { tenantId, dashboardId: 'd', id: '0', updatedAt: new Date(updatedAt) }, data: { position: { w: 6 } },
    });
    expect((await resize(13)).statusCode).toBe(422);
    expect((await resize(12)).json().data.position).toEqual({ w: 12 });
    expect((await reorder(['1','0'])).statusCode).toBe(422);
    expect((await reorder(order)).statusCode).toBe(200);
    expect(db.biDashboardWidget.updateMany).toHaveBeenCalledWith({
      where: { tenantId, dashboardId: 'd', id: '1' }, data: { sortOrder: 0 },
    });
    expect((await reorder([order[0], { id: 'missing', sortOrder: 1 }])).statusCode).toBe(409);
    actor.permissions = ['analytics:*', 'deals:read:all'];
    expect((await reorder(order)).statusCode).toBe(403);
    expect((await api.inject({ method: 'PATCH', url: path, payload: { isShared: true } })).statusCode).toBe(403);
    actor.permissions = owner.permissions;
    actor.sub = 'guest';
    expect((await api.inject({ url: path })).json().data).not.toHaveProperty('scheduleEmail');
    expect((await resize(6)).statusCode).toBe(404);
    expect((await reorder(order)).statusCode).toBe(404);
    expect((await api.inject({ method: 'PATCH', url: path, payload: { isShared: false } })).statusCode).toBe(404);
    actor.permissions = ['analytics:*'];
    expect((await api.inject({ url: path })).statusCode).toBe(403);
    actor.tenantId = 'other';
    expect((await api.inject({ url: path })).statusCode).toBe(404);
  } finally { await api.close(); }
});

it('exports a live workbook in widget order and withholds it if any source fails', async () => {
  const { api, actor } = await setup();
  try {
    const query = vi.fn(async (_url: string, options: RequestInit) => {
      const spec = JSON.parse(String(options.body));
      return Response.json({ data: { columns: [{ key: 'n', label: 'Count' }], rows: [{ n: spec.dataset === 'deals' ? 3 : 5 }] } });
    });
    vi.stubGlobal('fetch', query);
    const download = () => api.inject({ url: path + '/export', headers: { authorization: 'Bearer sample' } });
    const response = await download();
    expect(response.statusCode).toBe(200);
    const book = XLSX.read(response.rawPayload, { type: 'buffer' });
    expect(book.SheetNames.map(name => book.Sheets[name]!.A2.v)).toEqual([3,5]);
    expect(JSON.parse(String(query.mock.calls[0]?.[1].body))).toMatchObject({ perRecord: true, filters: widgets[0]!.spec.filters });
    query.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await download()).statusCode).toBe(502);
    actor.permissions = ['analytics:*', 'deals:read:all'];
    expect((await download()).statusCode).toBe(403);
    expect(query).toHaveBeenCalledTimes(3);
  } finally { await api.close(); }
});

it('runs a scheduled dashboard under live owner permissions without emailing or storing source rows', async () => {
  const { api, db } = await setup();
  try {
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'synthetic');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let revoked = false;
    const query = vi.fn(async (url: string) => {
      if (url.endsWith('/report-audience')) return Response.json({ success: true, data: revoked ? [] : [owner] });
      if (url.endsWith('/analytics/query')) return Response.json({ data: { rows: [{ value: 'sensitive' }] } });
      throw Error('unexpected request');
    });
    vi.stubGlobal('fetch', query);
    const schedule = (scheduleCron: string | null) => api.inject({ method: 'PATCH', url: path, payload: { scheduleCron } });
    expect((await schedule('bad')).statusCode).toBe(422);
    expect((await schedule('0 8 * * *')).json().data.nextRunAt).toBeTruthy();
    await runDueSchedules(db as never);
    expect(db.biDashboard.updateMany.mock.calls[0]?.[0].data).toMatchObject({ lastRunWidgets: 2, lastRunError: null });
    expect(JSON.stringify(db.biDashboard.updateMany.mock.calls)).not.toContain('sensitive');
    revoked = true;
    await runDueSchedules(db as never);
    expect(db.biDashboard.updateMany.mock.calls[1]?.[0].data.lastRunError).toContain('access');
    expect(query.mock.calls.filter(([url]) => url.endsWith('/analytics/query'))).toHaveLength(2);
    expect(query.mock.calls.some(([url]) => url.includes('outbox'))).toBe(false);
    expect((await schedule(null)).json().data.nextRunAt).toBeNull();
  } finally { await api.close(); }
});
