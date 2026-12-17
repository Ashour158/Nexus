// @vitest-environment node
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET, PUT } from './route';

const read = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', () => ({ readFile: read, readdir: async () => [] }));
const state = { tenantId: 'alpha', canManage: true, initialized: true, completed: false,
  steps: { profile: true }, updatedAt: '2026-12-17T00:10:00.000Z' };
const ok = (data: object) => Response.json({ success: true, data });

function request(method: 'GET' | 'PUT', tenant?: string, auth = 'Bearer active') {
  return new NextRequest('http://local.test/api/onboarding', {
    method,
    headers: { ...(tenant ? { 'x-tenant-id': tenant } : {}), authorization: auth },
    body: method === 'PUT' ? JSON.stringify({ steps: { import: true } }) : undefined,
  });
}

afterEach(() => { read.mockReset(); vi.unstubAllGlobals(); });

describe('Workspace setup proxy', () => {
  it('forwards a fresh bearer on cold reads and writes and never invents a tenant', async () => {
    const api = vi.fn().mockResolvedValueOnce(ok(state))
      .mockResolvedValueOnce(ok({ ...state, steps: { ...state.steps, import: true } }));
    vi.stubGlobal('fetch', api);
    expect((await (await GET(request('GET'))).json()).steps).toEqual(state.steps);
    expect(api.mock.calls[0]![1].headers).not.toHaveProperty('x-tenant-id');
    expect((await (await PUT(request('PUT', 'alpha'))).json()).steps.import).toBe(true);
    expect(api.mock.calls[1]![1]).toMatchObject({
      method: 'PATCH', cache: 'no-store', headers: { authorization: 'Bearer active', 'x-tenant-id': 'alpha' },
      body: JSON.stringify({ steps: { import: true } }),
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('fails closed for a changed workspace, missing auth, denied write, malformed response and outage', async () => {
    const api = vi.fn().mockResolvedValueOnce(ok(state)).mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(ok({})).mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', api);
    expect((await GET(request('GET', 'alpha', ''))).status).toBe(401);
    expect((await GET(request('GET', 'other'))).status).toBe(502);
    expect((await PUT(request('PUT'))).status).toBe(403);
    expect((await GET(request('GET'))).status).toBe(502);
    expect((await PUT(request('PUT'))).status).toBe(503);
    expect(read).not.toHaveBeenCalled();
  });

  it('imports a validated legacy file once for a verified, uninitialised administrator', async () => {
    const api = vi.fn().mockResolvedValueOnce(ok({ ...state, initialized: false, steps: {} }))
      .mockResolvedValueOnce(ok(state)).mockResolvedValueOnce(ok(state));
    vi.stubGlobal('fetch', api);
    read.mockResolvedValueOnce(JSON.stringify({ completed: false, steps: state.steps, updatedAt: state.updatedAt }));
    expect((await (await GET(request('GET'))).json()).steps).toEqual(state.steps);
    expect(read.mock.calls[0]![0]).toMatch(/[\\/]alpha\.json$/);
    expect(api.mock.calls[1]![0]).toMatch(/onboarding\?seed=1$/);
    expect(api.mock.calls[1]![1].method).toBe('PATCH');
    expect((await GET(request('GET'))).status).toBe(200);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not read a legacy file for ordinary members or overwrite malformed progress', async () => {
    const api = vi.fn().mockResolvedValueOnce(ok({ ...state, initialized: false, canManage: false }))
      .mockResolvedValueOnce(ok({ id: "a", tenantId: "other" }))
      .mockResolvedValueOnce(ok({ ...state, initialized: false }));
    vi.stubGlobal('fetch', api);
    expect((await GET(request('GET'))).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
    read.mockResolvedValueOnce('{broken');
    expect((await GET(request('GET'))).status).toBe(503);
    expect(api).toHaveBeenCalledTimes(3);
  });
});
