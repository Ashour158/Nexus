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

    if (path === '/api/v1/pipelines' && method === 'POST') {
      const pipeline = {
        id: `pipe-${store.pipelines.length + 1}`,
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
      const recordType = { id: `mod-${store.modules.length + 1}`, name: body.name, fields: [] as Array<Record<string, unknown>> };
      store.modules.push(recordType);
      return json({ success: true, data: { id: recordType.id, name: recordType.name } }, 201);
    }

    const fieldMatch = path.match(/^\/api\/v1\/custom-modules\/([^/]+)\/fields$/);
    if (fieldMatch && method === 'POST') {
      const recordType = store.modules.find((m) => m.id === fieldMatch[1]);
      if (!recordType) return json({ success: false, error: { message: 'module missing' } }, 404);
      recordType.fields.push(body);
      return json({ success: true, data: { id: `field-${recordType.fields.length}`, ...body } }, 201);
    }

    if (path === '/api/v1/saved-reports' && method === 'POST') {
      store.reports.push(body);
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
        expect(store.modules[index].fields.map((f) => f.name)).toEqual(
          module.fields.map((f) => f.name)
        );
      }

      expect(store.reports.map((r) => r.name)).toEqual(template.reports.map((r) => r.name));

      expect(payload.data.created).toMatchObject({
        pipeline: 1,
        stages: template.pipeline.stages.length,
        modules: template.modules.length,
        fields: template.modules.reduce((n, m) => n + m.fields.length, 0),
        reports: template.reports.length,
      });
      expect(payload.data.steps.every((s) => s.status === 'created')).toBe(true);
    });
  }

  it('rejects an unknown template without touching any service', async () => {
    const fetchMock = fakeServices(emptyStore());
    vi.stubGlobal('fetch', fetchMock);
    const route = await import('./route');

    const res = await route.POST(post('does-not-exist'));
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports the failing step and what it already created', async () => {
    const store = emptyStore();
    const base = fakeServices(store);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/saved-reports')) {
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
    // The pipeline and module work that did land is reported, not hidden.
    expect(payload.data.created.pipeline).toBe(1);
    expect(payload.data.created.modules).toBe(getSetupTemplate('services')!.modules.length);
    expect(payload.data.created.reports).toBe(0);
  });
});
