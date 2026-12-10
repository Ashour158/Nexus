// The internal lookups email-sync needs, and the limits on them.
//
// The sync has no user, so these routes are tenant-scoped and service-token
// only: exact match on a normalised email through the blind index, an id for
// the deals and calendar lookups, and a projection that answers "who is this
// and what does it link to" without returning the record.
import { beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { computeBlindIndex } from '@nexus/security';
import { registerInternalEmailSyncRoutes } from './internal-email-sync.routes.js';

const TOKEN = 'mesh-secret-for-tests';
const AUTH = { 'x-service-token': TOKEN, 'x-tenant-id': 'tenant-1' };

type ContactRow = {
  id: string;
  tenantId: string;
  email: string;
  emailHash: string;
  firstName: string;
  lastName: string;
  accountId: string;
  ownerId: string;
};

function makePrisma(state: {
  contacts?: ContactRow[];
  deals?: Array<{ tenantId: string; contactId: string; deal: { id: string; status: string; stage: { name: string } | null } }>;
  activities?: Array<{ tenantId: string; id: string; externalCalendarEventId: string | null; startDate: Date }>;
}) {
  const prisma = {
    contact: {
      findFirst: async ({ where }: { where: { tenantId: string; emailHash: string } }) =>
        (state.contacts ?? []).find((c) => c.tenantId === where.tenantId && c.emailHash === where.emailHash) ?? null,
    },
    dealContact: {
      findMany: async ({ where }: { where: { tenantId: string; contactId: string } }) =>
        (state.deals ?? [])
          .filter((d) => d.tenantId === where.tenantId && d.contactId === where.contactId)
          .map((d) => ({ deal: d.deal })),
    },
    activity: {
      findMany: async ({ where }: { where: { tenantId: string; startDate: { gte: Date; lte: Date } } }) =>
        (state.activities ?? []).filter(
          (a) =>
            a.tenantId === where.tenantId &&
            a.externalCalendarEventId !== null &&
            a.startDate >= where.startDate.gte &&
            a.startDate <= where.startDate.lte
        ),
    },
  };
  return prisma as never;
}

async function app(state: Parameters<typeof makePrisma>[0]) {
  process.env.INTERNAL_SERVICE_TOKEN = TOKEN;
  const server = Fastify({ logger: false });
  await registerInternalEmailSyncRoutes(server, makePrisma(state));
  await server.ready();
  return server;
}

const dana: ContactRow = {
  id: 'contact-1',
  tenantId: 'tenant-1',
  email: 'dana@client.test',
  emailHash: computeBlindIndex('dana@client.test'),
  firstName: 'Dana',
  lastName: 'Reyes',
  accountId: 'account-1',
  ownerId: 'user-1',
};

describe('internal email-sync lookups', () => {
  let server: Awaited<ReturnType<typeof app>>;

  beforeEach(async () => {
    server = await app({ contacts: [dana] });
  });

  it('refuses a caller without the service token', async () => {
    const res = await server.inject({ method: 'GET', url: '/api/v1/internal/contacts/by-email?email=dana@client.test' });
    expect(res.statusCode).toBe(401);
    await server.close();
  });

  it('refuses a caller that does not name a tenant', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/internal/contacts/by-email?email=dana@client.test',
      headers: { 'x-service-token': TOKEN },
    });
    expect(res.statusCode).toBe(400);
    await server.close();
  });

  it('matches the address exactly, case and whitespace aside, and returns only what the sync needs', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/internal/contacts/by-email?email=%20DANA@Client.Test%20',
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Record<string, unknown> | null };
    expect(body.data).toEqual({
      contactId: 'contact-1',
      displayName: 'Dana Reyes',
      accountId: 'account-1',
      ownerId: 'user-1',
    });
    await server.close();
  });

  it('does not fuzzy match a near miss', async () => {
    // A free-text search here would let any service enumerate a tenant's
    // contacts. The sync only ever asks about one exact address.
    for (const email of ['dana@client.tes', 'dana@client.testx', 'dan', 'dana']) {
      const res = await server.inject({
        method: 'GET',
        url: `/api/v1/internal/contacts/by-email?email=${encodeURIComponent(email)}`,
        headers: AUTH,
      });
      expect(res.statusCode, email).toBe(200);
      expect((res.json() as { data: unknown }).data, email).toBeNull();
    }
    await server.close();
  });

  it('answers null, not an error, when the tenant has no contact at that address', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/internal/contacts/by-email?email=nobody@client.test',
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { data: unknown }).data).toBeNull();
    await server.close();
  });

  it('never crosses tenants: the same address in another tenant is not returned', async () => {
    const otherTenant = { ...dana, tenantId: 'tenant-2', id: 'contact-2' };
    server = await app({ contacts: [otherTenant] });
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/internal/contacts/by-email?email=dana@client.test',
      headers: AUTH,
    });
    expect((res.json() as { data: unknown }).data).toBeNull();
    await server.close();
  });

  it('lists a contact deals with id, status and stage only', async () => {
    server = await app({
      contacts: [dana],
      deals: [
        { tenantId: 'tenant-1', contactId: 'contact-1', deal: { id: 'deal-1', status: 'OPEN', stage: { name: 'Negotiation' } } },
        { tenantId: 'tenant-2', contactId: 'contact-1', deal: { id: 'deal-other', status: 'OPEN', stage: { name: 'Negotiation' } } },
      ],
    });
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/internal/contacts/contact-1/deals',
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { data: unknown }).data).toEqual([{ id: 'deal-1', status: 'OPEN', stage: 'Negotiation' }]);
    await server.close();
  });

  it('returns only activities that carry a provider event id inside the window', async () => {
    server = await app({
      contacts: [dana],
      activities: [
        { tenantId: 'tenant-1', id: 'activity-in', externalCalendarEventId: 'evt-1', startDate: new Date('2026-12-15T10:00:00Z') },
        { tenantId: 'tenant-1', id: 'activity-out', externalCalendarEventId: 'evt-2', startDate: new Date('2026-12-20T10:00:00Z') },
        { tenantId: 'tenant-1', id: 'activity-none', externalCalendarEventId: null, startDate: new Date('2026-12-15T10:00:00Z') },
      ],
    });
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/internal/meetings/calendar?start=2026-12-14T10:00:00.000Z&end=2026-12-16T10:00:00.000Z',
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { data: unknown }).data).toEqual([{ id: 'activity-in', externalCalendarEventId: 'evt-1' }]);
    await server.close();
  });
});
