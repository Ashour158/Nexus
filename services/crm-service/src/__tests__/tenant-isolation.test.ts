/**
 * CRM under RLS, as the non-owner role: the tenant A/B boundary on the
 * authenticated routes, and the public deal room link that has no tenant at all.
 *
 * WHAT IS PROVEN
 *   1. NEGATIVE CONTROL: the app role with no tenant bound reads nothing.
 *   2. A contact created by tenant A is invisible to tenant B, in both
 *      directions, through the real routes.
 *   3. GET /api/v1/deal-rooms/:slug/public works with no Authorization header
 *      for a published room in either tenant, increments viewCount, and returns
 *      404 for an unpublished room and for a slug that does not exist.
 *   4. The slug setting admits exactly its own room: with app.deal_room_slug set
 *      to A's slug, B's room is not readable, and unset or empty admits nothing.
 *
 * WHY THE PUBLIC LINK NEEDS ITS OWN POLICY: it has no JWT, so no tenant is known
 * until the row is read, and the tenant_isolation policy matches nothing. The
 * raw client is the same app role, so the Prisma-level exemption crm-service used
 * before bought nothing once policies were enforced: the link 404'd for every
 * external viewer.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { createService, createTenantScopedClient, enterTenantScope, globalErrorHandler } from '@nexus/service-utils';
import { registerDealRoomRoutes } from '../routes/deal-room.routes.js';
import { registerContactsRoutes } from '../routes/contacts.routes.js';
// Declared here rather than imported from the enrichment suite's harness: this
// file must stand on its own, and a test helper is not a reason to depend on a
// sibling slice's file.
const JWT_SECRET = 'test-secret-value-that-is-long-enough-32';
process.env.AUDIT_TRAIL = process.env.AUDIT_TRAIL ?? 'off';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';

const OWNER_URL = process.env.CRM_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.CRM_TEST_ISOLATION_APP_DATABASE_URL ?? '';

/**
 * The contacts routes take a producer. Nothing on the boundary under test
 * publishes, so the stub records nothing and resolves: the point of the stub is
 * that the route module loads without a Kafka broker, not that it emits.
 */
const producer = {
  connect: async () => undefined,
  disconnect: async () => undefined,
  publish: async () => undefined,
  publishBatch: async () => undefined,
};

function describeWithDb(name: string, url: string, fn: () => void): void {
  if (url) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(`[crm-isolation] skipping "${name}": no database configured`);
  describe.skip(name, fn);
}

describeWithDb('crm deal rooms under RLS', OWNER_URL && APP_URL, () => {
  let owner: PrismaClient;
  let appClient: PrismaClient;
  let app: Awaited<ReturnType<typeof createService>>;
  let scoped: ReturnType<typeof createTenantScopedClient<PrismaClient>>;

  const slugA = randomBytes(16).toString('hex');
  const slugB = randomBytes(16).toString('hex');
  const slugUnpublished = randomBytes(16).toString('hex');

  beforeAll(async () => {
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } }, log: ['error'] });
    appClient = new PrismaClient({ datasources: { db: { url: APP_URL } }, log: ['error'] });

    app = await createService({
      name: 'crm-service-rls-test',
      port: 0,
      jwtSecret: JWT_SECRET,
      corsOrigins: ['http://localhost:3000'],
    });
    app.setErrorHandler(globalErrorHandler);

    // The wiring under test, as in src/server.ts.
    scoped = createTenantScopedClient(appClient);
    app.addHook('preHandler', async (request) => {
      const tenantId = (request as unknown as { requestContext?: { get: (k: string) => unknown } })
        .requestContext?.get('tenantId');
      const user = (request as unknown as { user?: { sub?: string } }).user;
      if (typeof tenantId === 'string' && tenantId) enterTenantScope({ tenantId, userId: user?.sub });
    });
    await registerDealRoomRoutes(app, scoped as never, appClient as never);
    // The authenticated half, wired the way src/server.ts wires it: the scoped
    // client is what the handlers get, so every statement runs inside the
    // tenant-bound transaction.
    await registerContactsRoutes(app, scoped as never, producer as never);
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appClient?.$disconnect();
    await owner?.$disconnect();
  });

  beforeEach(async () => {
    const [{ names }] = await owner.$queryRawUnsafe<{ names: string | null }[]>(
      `SELECT string_agg(format('%I', tablename), ', ') AS names
         FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`
    );
    if (names) await owner.$executeRawUnsafe(`TRUNCATE TABLE ${names} RESTART IDENTITY CASCADE`);
  });

  async function seedRoom(tenantId: string, slug: string, isPublished: boolean) {
    // A Deal carries required relations to Account, Pipeline and Stage, so the
    // seed builds the chain rather than a bare row. This is the shape the
    // datamodel demands; the assertions only ever look at the room.
    const ownerId = `c${randomBytes(9).toString('hex')}`;
    const account = await owner.account.create({
      data: { tenantId, ownerId, name: `Account ${slug.slice(0, 6)}` } as never,
    });
    const pipeline = await owner.pipeline.create({
      data: { tenantId, name: `Pipeline ${slug.slice(0, 6)}` } as never,
    });
    const stage = await owner.stage.create({
      data: { tenantId, pipelineId: pipeline.id, name: `Stage ${slug.slice(0, 6)}`, order: 0 } as never,
    });
    const deal = await owner.deal.create({
      data: {
        tenantId,
        ownerId,
        accountId: account.id,
        pipelineId: pipeline.id,
        stageId: stage.id,
        name: `Deal ${slug.slice(0, 6)}`,
        amount: 1000,
      } as never,
    });
    return owner.dealRoom.create({
      data: { tenantId, dealId: deal.id, title: `Room ${tenantId}`, slug, isPublished } as never,
    });
  }

  const view = (slug: string) =>
    app.inject({ method: 'GET', url: `/api/v1/deal-rooms/${slug}/public` });

  it('NEGATIVE CONTROL: the app role with no tenant bound reads no deal room', async () => {
    await seedRoom('tenant-a', slugA, true);
    const rows = await appClient.$queryRawUnsafe('SELECT id FROM "DealRoom"');
    expect(rows).toEqual([]);
  });

  it("serves tenant A's published room to an anonymous buyer", async () => {
    await seedRoom('tenant-a', slugA, true);
    const res = await view(slugA);
    expect(res.statusCode, res.payload).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.data.title).toBe('Room tenant-a');
    expect(body.data.viewCount).toBe(1);
  });

  it("serves tenant B's published room too, so the policy scopes by slug and not by tenant luck", async () => {
    await seedRoom('tenant-a', slugA, true);
    await seedRoom('tenant-b', slugB, true);
    expect((await view(slugB)).statusCode).toBe(200);
  });

  it('returns 404 for an unpublished room and for an unknown slug', async () => {
    await seedRoom('tenant-a', slugUnpublished, false);
    expect((await view(slugUnpublished)).statusCode).toBe(404);
    expect((await view(randomBytes(16).toString('hex'))).statusCode).toBe(404);
  });

  it("cannot read another tenant's room through a bound slug", async () => {
    await seedRoom('tenant-a', slugA, true);
    await seedRoom('tenant-b', slugB, true);
    const rows = await appClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.deal_room_slug', $1, true)`, slugB);
      return tx.$queryRawUnsafe<{ slug: string }[]>('SELECT slug FROM "DealRoom"');
    });
    expect(rows).toEqual([{ slug: slugB }]);
  });

  it('admits nothing when the slug setting is empty (fails closed)', async () => {
    await seedRoom('tenant-a', slugA, true);
    const rows = await appClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.deal_room_slug', '', true)`);
      return tx.$queryRawUnsafe('SELECT id FROM "DealRoom"');
    });
    expect(rows).toEqual([]);
  });

  // ── the authenticated half: contacts through the real routes ──────────────
  // Typed locally for the same reason ticket-service does it: @fastify/jwt
  // decorates the instance at runtime and crm-service does not declare it.
  const jwt = () => (app as unknown as { jwt: { sign: (payload: object) => string } }).jwt;

  const tokenFor = (tenantId: string) =>
    `Bearer ${jwt().sign({
      sub: `user-${tenantId}`,
      tenantId,
      email: 'agent@example.com',
      roles: ['ADMIN'],
      permissions: ['contacts:read', 'contacts:create', 'contacts:update', 'deals:read'],
    })}`;

  // CreateContactSchema validates ownerId and accountId as cuids, so the seeded
  // ids are cuid-shaped rather than readable.
  const cuid = () => `c${randomBytes(9).toString('hex')}`;

  async function seedAccount(tenantId: string, id: string) {
    return owner.account.create({
      data: { id, tenantId, ownerId: cuid(), name: `Account ${tenantId}` } as never,
    });
  }

  const createContact = (tenantId: string, firstName: string, accountId: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/contacts',
      headers: {
        authorization: tokenFor(tenantId),
        'idempotency-key': randomBytes(12).toString('hex'),
      },
      payload: {
        firstName,
        lastName: 'Boundary',
        ownerId: cuid(),
        accountId,
        email: `${firstName.toLowerCase()}.${randomBytes(4).toString('hex')}@example.com`,
      },
    });

  const listContacts = (tenantId: string) =>
    app.inject({
      method: 'GET',
      url: '/api/v1/contacts',
      headers: { authorization: tokenFor(tenantId) },
    });

  const namesIn = (payload: string): string[] => {
    const body = JSON.parse(payload) as { data?: { data?: { firstName?: string }[] } };
    return (body.data?.data ?? []).map((row) => row.firstName ?? '');
  };

  it('NEGATIVE CONTROL: the app role with no tenant bound reads no contact', async () => {
    const account = await seedAccount('tenant-a', cuid());
    await owner.contact.create({
      data: {
        tenantId: 'tenant-a',
        ownerId: cuid(),
        accountId: account.id,
        firstName: 'Hidden',
        lastName: 'Row',
      } as never,
    });
    const rows = await appClient.$queryRawUnsafe('SELECT id FROM "Contact"');
    expect(rows).toEqual([]);
  });

  it("keeps tenant A's contact out of tenant B and tenant B's out of tenant A, through the routes", async () => {
    const accountA = await seedAccount('tenant-a', cuid());
    const accountB = await seedAccount('tenant-b', cuid());

    const createdA = await createContact('tenant-a', 'Amina', accountA.id);
    expect(createdA.statusCode, createdA.payload).toBe(201);
    const createdB = await createContact('tenant-b', 'Bilal', accountB.id);
    expect(createdB.statusCode, createdB.payload).toBe(201);

    const listA = await listContacts('tenant-a');
    expect(listA.statusCode, listA.payload).toBe(200);
    expect(namesIn(listA.payload)).toContain('Amina');
    expect(namesIn(listA.payload)).not.toContain('Bilal');

    const listB = await listContacts('tenant-b');
    expect(listB.statusCode, listB.payload).toBe(200);
    expect(namesIn(listB.payload)).toContain('Bilal');
    expect(namesIn(listB.payload)).not.toContain('Amina');
    // ~14s of this is buildReadAccessContext's outbound call finding nothing to
    // talk to. Deliberately not stubbed: the point of running the real route is
    // that the real path runs.
  }, 60_000);
});
