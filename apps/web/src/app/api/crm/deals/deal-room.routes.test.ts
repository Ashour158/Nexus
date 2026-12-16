import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * These tests stand up a fake crm-service that implements the REAL routes the
 * service registers (see services/crm-service/src/routes/deal-room.routes.ts and
 * stakeholders.routes.ts), drive the web BFF handlers, and read the data back.
 *
 * They exist because the deal room panel was built against /api/crm/deals/:id/room
 * and /room/items while only the stakeholders proxy existed: the UI shipped, the
 * service endpoints were live, and nothing joined them. A test that only asserted
 * "the component rendered" would have passed the whole time.
 */

type Store = {
  stakeholders: Array<Record<string, unknown>>;
  rooms: Map<string, Record<string, unknown>>;
  items: Array<Record<string, unknown>>;
};

function crmSimulator(store: Store) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    const stakeholderMatch = path.match(/^\/deals\/([^/]+)\/stakeholders$/);
    if (stakeholderMatch && method === 'POST') {
      const row = { id: `sh-${store.stakeholders.length + 1}`, dealId: stakeholderMatch[1], ...body };
      store.stakeholders.push(row);
      return json({ success: true, data: row }, 201);
    }
    if (stakeholderMatch && method === 'GET') {
      return json({ success: true, data: store.stakeholders });
    }

    const itemMatch = path.match(/^\/deals\/([^/]+)\/room\/items$/);
    if (itemMatch && method === 'POST') {
      const dealId = itemMatch[1];
      const room = store.rooms.get(dealId) ?? { id: `room-${dealId}`, dealId, items: [] };
      const item = {
        id: `item-${store.items.length + 1}`,
        title: body.title,
        owner: body.owner,
        ownerName: body.ownerName ?? null,
        dueDate: body.dueDate ?? null,
        completedAt: null,
        position: store.items.length,
      };
      store.items.push(item);
      room.items = [...(room.items as unknown[]), item];
      store.rooms.set(dealId, room);
      return json({ success: true, data: item }, 201);
    }

    const itemPatchMatch = path.match(/^\/deals\/([^/]+)\/room\/items\/([^/]+)$/);
    if (itemPatchMatch && method === 'PATCH') {
      const id = itemPatchMatch[2];
      const item = store.items.find((i) => i.id === id);
      if (!item) return json({ success: false, error: { code: 'NOT_FOUND' } }, 404);
      Object.assign(item, body);
      return json({ success: true, data: item });
    }

    const roomMatch = path.match(/^\/deals\/([^/]+)\/room$/);
    if (roomMatch && method === 'GET') {
      const dealId = roomMatch[1];
      const room = store.rooms.get(dealId);
      if (!room) return json({ success: false, error: { code: 'NOT_FOUND' } }, 404);
      return json({ success: true, data: room });
    }

    return json({ success: false, error: { code: 'UNHANDLED', message: `${method} ${path}` } }, 500);
  });
}

function req(path: string, init?: { method?: string; body?: unknown }) {
  return new NextRequest(`http://localhost${path}`, {
    method: init?.method ?? 'GET',
    headers: { authorization: 'Bearer test-token', 'x-tenant-id': 'tenant-1' },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

const emptyStore = (): Store => ({ stakeholders: [], rooms: new Map(), items: [] });

describe('deal room BFF routes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('creates a stakeholder through the API and reads it back on the deal', async () => {
    const store = emptyStore();
    const fetchMock = crmSimulator(store);
    vi.stubGlobal('fetch', fetchMock);

    const route = await import('./[dealId]/stakeholders/route');
    const created = await route.POST(
      req('/api/crm/deals/deal-1/stakeholders', {
        method: 'POST',
        body: { contactId: 'contact-9', role: 'Champion', influence: 80, sentiment: 'Positive' },
      }),
      { params: Promise.resolve({ dealId: 'deal-1' }) }
    );
    expect(created.status).toBe(201);

    const listed = await route.GET(req('/api/crm/deals/deal-1/stakeholders'), {
      params: Promise.resolve({ dealId: 'deal-1' }),
    });
    const payload = (await listed.json()) as { data: Array<Record<string, unknown>> };

    expect(payload.data).toHaveLength(1);
    expect(payload.data[0]).toMatchObject({
      dealId: 'deal-1',
      contactId: 'contact-9',
      role: 'Champion',
    });
    // And it went to the crm-service path the service actually registers.
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'http://localhost:3001/api/v1/deals/deal-1/stakeholders'
    );
  });

  it('adds a mutual action item and returns it inside the deal room', async () => {
    const store = emptyStore();
    vi.stubGlobal('fetch', crmSimulator(store));

    const items = await import('./[dealId]/room/items/route');
    const room = await import('./[dealId]/room/route');

    const added = await items.POST(
      req('/api/crm/deals/deal-2/room/items', {
        method: 'POST',
        body: { title: 'Send security questionnaire', owner: 'buyer', dueDate: '2026-12-18' },
      }),
      { params: Promise.resolve({ dealId: 'deal-2' }) }
    );
    expect(added.status).toBe(201);

    const read = await room.GET(req('/api/crm/deals/deal-2/room'), { params: Promise.resolve({ dealId: 'deal-2' }) });
    const payload = (await read.json()) as { data: { items: Array<Record<string, unknown>> } };
    expect(payload.data.items).toHaveLength(1);
    expect(payload.data.items[0]).toMatchObject({
      title: 'Send security questionnaire',
      owner: 'buyer',
      dueDate: '2026-12-18',
    });
  });

  it('ticks an item off through the item route', async () => {
    const store = emptyStore();
    vi.stubGlobal('fetch', crmSimulator(store));

    const items = await import('./[dealId]/room/items/route');
    const item = await import('./[dealId]/room/items/[id]/route');

    const added = await items.POST(
      req('/api/crm/deals/deal-3/room/items', {
        method: 'POST',
        body: { title: 'Legal review', owner: 'rep' },
      }),
      { params: Promise.resolve({ dealId: 'deal-3' }) }
    );
    const created = (await added.json()) as { data: { id: string } };

    const patched = await item.PATCH(
      req(`/api/crm/deals/deal-3/room/items/${created.data.id}`, {
        method: 'PATCH',
        body: { completedAt: '2026-12-11T09:00:00.000Z' },
      }),
      { params: Promise.resolve({ dealId: 'deal-3', id: created.data.id }) }
    );

    expect(patched.status).toBe(200);
    const payload = (await patched.json()) as { data: Record<string, unknown> };
    expect(payload.data.completedAt).toBe('2026-12-11T09:00:00.000Z');
  });

  it('passes a 404 through instead of masking it as success', async () => {
    vi.stubGlobal('fetch', crmSimulator(emptyStore()));
    const room = await import('./[dealId]/room/route');

    const res = await room.GET(req('/api/crm/deals/unknown/room'), { params: Promise.resolve({ dealId: 'unknown' }) });
    expect(res.status).toBe(404);
  });

  it('forwards the tenant and bearer token to the service', async () => {
    const store = emptyStore();
    const fetchMock = crmSimulator(store);
    vi.stubGlobal('fetch', fetchMock);
    const route = await import('./[dealId]/room/route');

    await route.GET(req('/api/crm/deals/deal-4/room'), { params: Promise.resolve({ dealId: 'deal-4' }) });

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.headers).toMatchObject({
      authorization: 'Bearer test-token',
      'x-tenant-id': 'tenant-1',
    });
  });
});
