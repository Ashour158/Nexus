import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SETUP_TEMPLATES, getSetupTemplate } from '@/config/setup-templates';

/**
 * Proves a template seeds what it claims.
 *
 * The fake services below implement the endpoints the seeder calls and store what
 * they receive, so the assertions are about records that were actually created,
 * not about fetch being called: for every template, the pipeline exists with all
 * its stages, every declared field exists on its module, and every report exists.
 * A template that promises a stage it does not create fails here.
 */

type Store = {
  pipelines: Array<{ id: string; name: string; stages: Array<Record<string, unknown>> }>;
  modules: Array<{ id: string; name: string; fields: Array<Record<string, unknown>> }>;
  reports: Array<Record<string, unknown>>;
};

function fakeServices(store: Store) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
    const path = url.pathname;
    if (path === '/api/v1/audit-logs/setup-template' && method === 'POST') return json({success:true}, 201);
    if (method === 'GET') {
      if (path === '/api/v1/pipelines') return json({ data: store.pipelines });
      if (path === '/api/v1/custom-modules/capacity') return json({ data: { allowed: true, mode: 'hard', used: 1, limit: 10 } });
      if (path === '/api/v1/custom-modules') return json({ data: store.modules });
      if (path === '/api/v1/saved-reports') return json({ data: store.reports });
      const moduleId = path.split('/')[4];
      if (path.endsWith('/fields')) return json({ data: store.modules.find(m => m.id === moduleId)?.fields });
    }

    if (path === '/api/v1/pipelines' && method === 'POST') {
      const pipeline = {
        id: `pipe-${store.pipelines.length + 1}`,
        currency: body.currency,
        name: body.name,
        stages: (body.stages ?? []).map((s: Record<string, unknown>, i: number) => ({
          id: `stage-${i + 1}`,
          ...s,
        })),
      };
      store.pipelines.push(pipeline);
      return json({ success: true, data: pipeline }, 201);
    }

    if (path === '/api/v1/custom-modules' && method === 'POST') {
      const recordType = { ...body, id: `mod-${store.modules.length + 1}`, name: body.apiName, fields: [] as Array<Record<string, unknown>> };
      store.modules.push(recordType);
      return json({ success: true, data: { id: recordType.id, name: recordType.name } }, 201);
    }

    const fieldMatch = path.match(/^\/api\/v1\/custom-modules\/([^/]+)\/fields$/);
    if (fieldMatch && method === 'POST') {
      const recordType = store.modules.find((m) => m.id === fieldMatch[1]);
      if (!recordType) return json({ success: false, error: { message: 'module missing' } }, 404);
      recordType.fields.push({ ...body, id: `field-${recordType.fields.length + 1}` });
      return json({ success: true, data: { id: `field-${recordType.fields.length}`, ...body } }, 201);
    }

    if (path === '/api/v1/saved-reports' && method === 'POST') {
      store.reports.push({ ...body, id: `report-${store.reports.length + 1}` });
      return json({ success: true, data: { id: `report-${store.reports.length}`, ...body } }, 201);
    }

    return json({ success: false, error: { message: `unhandled ${method} ${path}` } }, 500);
  });
}

const emptyStore = (): Store => ({ pipelines: [], modules: [], reports: [] });

function post(templateId: string) {
  return new NextRequest('http://localhost/api/setup/apply-template', {
    method: 'POST',
    headers: { authorization: 'Bearer t', 'x-tenant-id': 'tenant-1' },
    body: JSON.stringify({ templateId }),
  });
}

describe('setup templates', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('offers the three trades the setup flow promises', () => {
    expect(SETUP_TEMPLATES.map((t) => t.id).sort()).toEqual(['product', 'regulated', 'services']);
    for (const template of SETUP_TEMPLATES) {
      expect(template.pipeline.stages.length).toBeGreaterThanOrEqual(5);
      expect(template.modules.length).toBeGreaterThan(0);
      expect(template.reports.length).toBeGreaterThanOrEqual(2);
    }
  });

  for (const template of SETUP_TEMPLATES) {
    it(`seeds every record it claims for "${template.id}"`, async () => {
      const store = emptyStore();
      vi.stubGlobal('fetch', fakeServices(store));
      const route = await import('./route');

      const res = await route.POST(post(template.id));
      expect(res.status).toBe(201);

      const payload = (await res.json()) as {
        data: { created: Record<string, number>; steps: Array<{ status: string }> };
      };

      // The manifest is not just a count of calls: check the stored records.
      expect(store.pipelines).toHaveLength(1);
      expect(store.pipelines[0].name).toBe(template.pipeline.name);
      expect(store.pipelines[0].stages).toHaveLength(template.pipeline.stages.length);
      expect(store.pipelines[0].stages.map((s) => s.name)).toEqual(
        template.pipeline.stages.map((s) => s.name)
      );

      expect(store.modules).toHaveLength(template.modules.length);
      for (const [index, module] of template.modules.entries()) {
        expect(store.modules[index].name).toBe(module.name);
        expect(store.modules[index].fields.map((f) => f.apiName)).toEqual(
          module.fields.map((f) => f.name)
        );
      }

      expect(store.reports.map((r) => r.name)).toEqual(template.reports.map((r) => r.name));

      for (const [index, report] of template.reports.entries()) {
        expect(store.reports[index]).toMatchObject({
          objectType: report.entity === 'custom' ? 'custom:mod-1' : report.entity,
          columns: [report.groupBy, report.metric], groupBy: report.groupBy,
        });
      }
      expect(payload.data.created).toMatchObject({
        pipeline: 1,
        stages: template.pipeline.stages.length,
        modules: template.modules.length,
        fields: template.modules.reduce((n, m) => n + m.fields.length, 0),
        reports: template.reports.length,
      });
      expect(payload.data.steps.every((s) => s.status === 'created')).toBe(true);
      const calls = vi.mocked(fetch).mock.calls;
      const receipt = JSON.parse(String(calls[calls.length - 1][1]?.body));
      expect(receipt).toMatchObject({template:template.id,status:'completed'});
      expect(receipt.objects).toContainEqual({
        label:'Stage · ' + template.pipeline.stages[0].name, id:'stage-1', status:'created',
      });
      const retry = await route.POST(post(template.id));
      expect((await retry.json()).data.steps.every((s: {status: string}) => s.status === 'reused')).toBe(true);
      expect(store.pipelines).toHaveLength(1);
      expect(store.modules).toHaveLength(template.modules.length);
      expect(store.reports).toHaveLength(template.reports.length);
    });
  }

  it('does not create anything when the authenticated installation cannot be logged', async () => {
    const store = emptyStore();
    const base = fakeServices(store);
    vi.stubGlobal('fetch', vi.fn(async (input:RequestInfo|URL, init?:RequestInit) =>
      String(input).endsWith('/audit-logs/setup-template') ? new Response(null,{status:403}) : base(input,init)));
    const route = await import('./route');
    expect((await route.POST(post('regulated'))).status).toBe(403);
    expect(store).toEqual(emptyStore());
  });

  it('rejects an unknown template without touching any service', async () => {
    const fetchMock = fakeServices(emptyStore());
    vi.stubGlobal('fetch', fetchMock);
    const route = await import('./route');

    const res = await route.POST(post('does-not-exist'));
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resumes the prior regulated pipeline only when every stage still matches', async () => {
    const store = emptyStore();
    const base = fakeServices(store);
    const template = getSetupTemplate('regulated')!;
    await base('http://localhost/api/v1/pipelines', { method: 'POST', body: JSON.stringify(template.pipeline) });
    vi.stubGlobal('fetch', base);
    const route = await import('./route');
    expect((await route.POST(post('regulated'))).status).toBe(201);
    expect(store.pipelines).toHaveLength(1);
    expect(store.modules[0].fields).toHaveLength(5);
    expect(store.reports).toHaveLength(2);
    store.pipelines[0].stages[0].name = 'Local override';
    expect((await route.POST(post('regulated'))).status).toBe(502);
    expect(store.pipelines[0].stages[0].name).toBe('Local override');
  });

  it('does not create a pipeline or any records without plan capacity', async () => {
    const store = emptyStore();
    const base = fakeServices(store);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/capacity') ? Response.json({ data: { allowed: false, used: 1, limit: 1, mode: 'hard' } }) : base(input, init)));
    const route = await import('./route');
    const result = await route.POST(post('regulated'));
    expect(result.status).toBe(502);
    expect(store).toEqual(emptyStore());
  });

  it('reports the failing step and what it already created', async () => {
    const store = emptyStore();
    const base = fakeServices(store);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/saved-reports') && init?.method === 'POST') {
          return new Response(JSON.stringify({ success: false, error: { message: 'report engine down' } }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        return base(input as RequestInfo, init);
      })
    );
    const route = await import('./route');

    const res = await route.POST(post('services'));
    expect(res.status).toBe(502);
    const payload = (await res.json()) as {
      error: { message: string };
      data: { created: Record<string, number>; steps: Array<{ step: string; status: string }> };
    };
    expect(payload.error.message).toContain('report');
    // No active pipeline until controls are in place.
    expect(payload.data.created.pipeline).toBe(0);
    expect(payload.data.created.modules).toBe(getSetupTemplate('services')!.modules.length);
    expect(payload.data.created.reports).toBe(0);
    vi.stubGlobal('fetch', base);
    expect((await route.POST(post('services'))).status).toBe(201);
    expect(store.modules).toHaveLength(1);
    expect(store.pipelines).toHaveLength(1);
    expect(store.reports).toHaveLength(2);
  });
});
