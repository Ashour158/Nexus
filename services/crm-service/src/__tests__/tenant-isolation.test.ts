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

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { createService, createTenantScopedClient, enterTenantScope, globalErrorHandler, runInTenantScope, runWithTenant } from '@nexus/service-utils';
import { registerDealRoomRoutes } from '../routes/deal-room.routes.js';
import { registerContactsRoutes } from '../routes/contacts.routes.js';
import { registerDealsRoutes } from '../routes/deals.routes.js';
import { registerStakeholderRoutes } from '../routes/stakeholders.routes.js';
import { registerAccountsRoutes } from '../routes/accounts.routes.js';
import { registerLeadsRoutes } from '../routes/leads.routes.js';
import { registerActivitiesRoutes } from '../routes/activities.routes.js';
import { registerNotesRoutes } from '../routes/notes.routes.js';
import { OutboxPublisher, OutboxWriteRefusedError } from '@nexus/outbox';
import { resetDatabase } from '@nexus/testing';
import { TOPICS } from '@nexus/kafka';
import * as blueprint from '../lib/blueprint-client.js';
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
    // The other families that own a single-row update/delete-by-id route. A route
    // that is not registered answers Fastify's own "Route ... not found", which is
    // also a 404, so a status-only assertion would pass for the wrong reason.
    await registerDealsRoutes(app, scoped as never, producer as never);
    await registerStakeholderRoutes(app, scoped as never);
    await registerAccountsRoutes(app, scoped as never, producer as never);
    await registerLeadsRoutes(app, scoped as never, producer as never);
    await registerActivitiesRoutes(app, scoped as never, producer as never);
    await registerNotesRoutes(app, scoped as never);
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appClient?.$disconnect();
    await owner?.$disconnect();
  });

  // The reset is the shared one: it truncates in table-name order, holds a
  // lock_timeout and retries a lost lock race out loud. It lives in
  // @nexus/testing so this suite and the ticket one cannot drift apart on the
  // thing that deadlocked them.
  beforeEach(async () => {
    await resetDatabase(owner);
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

  it('round-trips a stakeholder without granting another tenant read or edit access', async () => {
    const room = await seedRoom('tenant-a', slugA, true);
    const contact = await seedParentContact('tenant-a', 'buyer');
    const url = '/api/v1/deals/' + room.dealId + '/stakeholders';
    const headers = { authorization: tokenFor('tenant-a') };
    const other = { authorization: tokenFor('tenant-b') };
    const add = () => app.inject({ method: 'POST', url, headers, payload: { contactId: contact.id, role: 'Champion' } });
    const created = await add();
    expect(created.statusCode).toBe(201);
    const item = url + '/' + created.json().data.id;
    const payload = { role: 'Coach', influence: 95 };
    expect((await app.inject({ method: 'GET', url, headers: other })).json().data).toEqual([]);
    expect((await app.inject({ method: 'PATCH', url: item, headers: other, payload })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PATCH', url: item, headers, payload })).json().data).toMatchObject(payload);
    expect((await app.inject({ method: 'DELETE', url: item, headers })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url, headers })).json().data).toEqual([]);
    expect((await add()).statusCode).toBe(201);
  });

  // A route that was never registered answers with Fastify's own 404, whose body is
  // {"message":"Route GET:/api/... not found"}. That is a 404 too, so a status-only
  // assertion passes for the wrong reason - which is what happened to six deal cases
  // in this file before their families were registered. Every route call in this
  // suite goes through here first, so a family that stops being registered fails
  // loudly instead of quietly turning a case into decoration.
  const expectNotRouteMiss = (response: { payload: string }, label: string) => {
    expect(
      response.payload,
      `${label}: the route must exist, not answer Fastify's route miss`
    ).not.toMatch(/"message":"Route (GET|POST|PATCH|PUT|DELETE):/);
  };

  const view = async (slug: string) => {
    const response = await app.inject({ method: 'GET', url: `/api/v1/deal-rooms/${slug}/public` });
    expectNotRouteMiss(response, `GET /api/v1/deal-rooms/${slug}/public`);
    return response;
  };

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
      permissions: [
        'contacts:read', 'contacts:create', 'contacts:update', 'contacts:delete',
        'accounts:read', 'accounts:create', 'accounts:update', 'accounts:delete',
        'leads:read', 'leads:create', 'leads:update', 'leads:delete',
        'activities:read', 'activities:create', 'activities:update', 'activities:delete',
        'notes:read', 'notes:create', 'notes:update', 'notes:delete',
        'deals:read', 'deals:create', 'deals:update', 'deals:delete', 'deals:win_loss',
      ],
    })}`;

  // CreateContactSchema validates ownerId and accountId as cuids, so the seeded
  // ids are cuid-shaped rather than readable.
  const cuid = () => `c${randomBytes(9).toString('hex')}`;

  async function seedAccount(tenantId: string, id: string) {
    return owner.account.create({
      data: { id, tenantId, ownerId: cuid(), name: `Account ${tenantId}` } as never,
    });
  }

  const createContact = async (tenantId: string, firstName: string, accountId: string) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/contacts',
      headers: {
        authorization: tokenFor(tenantId),
        'idempotency-key': randomBytes(12).toString('hex'),
      },
      payload: {
        firstName,
        lastName: 'Boundary',
        ownerId: `user-${tenantId}`,
        accountId,
        email: `${firstName.toLowerCase()}.${randomBytes(4).toString('hex')}@example.com`,
      },
    });
    expectNotRouteMiss(response, 'POST /api/v1/contacts');
    return response;
  };

  const listContacts = async (tenantId: string) => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/contacts',
      headers: { authorization: tokenFor(tenantId) },
    });
    expectNotRouteMiss(response, 'GET /api/v1/contacts');
    return response;
  };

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

  // ── the child tables, which carry no tenant of their own ─────────────────
  // Four tables have no tenantId column: ContactAddress, ContactEmail (through
  // contactId), EmailMessage (through threadId) and DuplicateRecord (through
  // groupId). The catalog-derived loop only polices tables that HAVE a tenant
  // column, so before 20261211170000 these four had no policy and no row level
  // security at all, and the app role read every tenant's rows. Each case below
  // seeds a row for both tenants as the owner, then reads as the non-owner role
  // with tenant-a bound.

  type ChildSpec = {
    table: string;
    /** Inserts one row for `tenantId` as the owner. */
    seed: (tenantId: string) => Promise<void>;
    /** A value only the seeded row for that tenant carries. */
    marker: (tenantId: string) => string;
    /** The column the marker lives in. */
    column: string;
  };

  async function seedParentContact(tenantId: string, tag: string) {
    const ownerId = `c${randomBytes(9).toString('hex')}`;
    const account = await owner.account.create({
      data: { tenantId, ownerId, name: `Account ${tag}` } as never,
    });
    return owner.contact.create({
      data: {
        tenantId,
        ownerId,
        accountId: account.id,
        firstName: `First ${tag}`,
        lastName: `Last ${tag}`,
      } as never,
    });
  }

  const childSpecs: ChildSpec[] = [
    {
      table: 'ContactEmail',
      column: 'email',
      marker: (t) => `${t}@address.example`,
      seed: async (tenantId) => {
        const contact = await seedParentContact(tenantId, `mail-${tenantId}`);
        await owner.contactEmail.create({
          data: { contactId: contact.id, email: `${tenantId}@address.example` } as never,
        });
      },
    },
    {
      table: 'ContactAddress',
      column: 'street',
      marker: (t) => `Street of ${t}`,
      seed: async (tenantId) => {
        const contact = await seedParentContact(tenantId, `addr-${tenantId}`);
        await owner.contactAddress.create({
          data: { contactId: contact.id, street: `Street of ${tenantId}` } as never,
        });
      },
    },
    {
      table: 'EmailMessage',
      column: 'subject',
      marker: (t) => `Subject ${t}`,
      seed: async (tenantId) => {
        const thread = await owner.emailThread.create({
          data: {
            tenantId,
            externalId: `ext-${tenantId}-${randomBytes(4).toString('hex')}`,
            subject: `Thread ${tenantId}`,
            provider: 'gmail',
          } as never,
        });
        await owner.emailMessage.create({
          data: {
            threadId: thread.id,
            externalId: `msg-${tenantId}-${randomBytes(4).toString('hex')}`,
            fromEmail: `from-${tenantId}@example.com`,
            toEmails: [`to-${tenantId}@example.com`],
            ccEmails: [],
            subject: `Subject ${tenantId}`,
            sentAt: new Date('2026-12-01T00:00:00Z'),
            direction: 'inbound',
          } as never,
        });
      },
    },
    {
      table: 'DuplicateRecord',
      column: 'recordId',
      marker: (t) => `record-${t}`,
      seed: async (tenantId) => {
        const group = await owner.duplicateGroup.create({
          data: { tenantId, entityType: 'contact' } as never,
        });
        await owner.duplicateRecord.create({
          data: { groupId: group.id, recordId: `record-${tenantId}`, score: 0.9 } as never,
        });
      },
    },
  ];

  for (const spec of childSpecs) {
    it(`admits only the current tenant's rows in ${spec.table}, and nothing with no tenant bound`, async () => {
      await spec.seed('tenant-a');
      await spec.seed('tenant-b');

      // No tenant bound: the parent's policy admits nothing, so the derived
      // policy admits nothing. This is the control that fails if the policy is
      // dropped, because the table then has no row level security at all.
      // Columns are quoted: these tables use camelCase column names, and an
      // unquoted identifier folds to lower case and does not exist.
      const unbound = await appClient.$queryRawUnsafe<unknown[]>(
        `SELECT "${spec.column}" AS value FROM "${spec.table}"`
      );
      expect(unbound).toEqual([]);

      // tenant-a bound: exactly its own row, and not tenant-b's.
      const bound = await appClient.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_tenant_id', $1, true)`, 'tenant-a');
        return tx.$queryRawUnsafe<{ value: string }[]>(
          `SELECT "${spec.column}" AS value FROM "${spec.table}"`
        );
      });
      const seen = bound.map((row) => row.value);
      expect(seen).toEqual([spec.marker('tenant-a')]);
      expect(seen).not.toContain(spec.marker('tenant-b'));
    });
  }

  it('THE MEASURED CASE: a tenant-b ContactEmail row is invisible to tenant-a', async () => {
    // The exact read that returned 1 before 20261211170000 and returns 0 after
    // it: tenant-a bound, one tenant-b row seeded, count of the child table.
    // Kept as its own case because it is the acceptance test.
    await childSpecs[0].seed('tenant-b');
    const rows = await appClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_tenant_id', $1, true)`, 'tenant-a');
      return tx.$queryRawUnsafe<{ n: bigint }[]>('SELECT count(*)::bigint AS n FROM "ContactEmail"');
    });
    expect(Number(rows[0].n)).toBe(0);
  });

  it('writes a child row for the current tenant and refuses one for another', async () => {
    // Enabling RLS without a write policy would have denied every INSERT on
    // these tables, so the policy is FOR ALL and this proves both halves: the
    // insert under a bound tenant succeeds, and an insert pointing at another
    // tenant's parent is refused by WITH CHECK.
    const contactA = await seedParentContact('tenant-a', 'write-a');
    const contactB = await seedParentContact('tenant-b', 'write-b');

    const insert = (contactId: string, email: string) =>
      appClient.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_tenant_id', $1, true)`, 'tenant-a');
        return tx.$executeRawUnsafe(
          `INSERT INTO "ContactEmail" (id, "contactId", email, label, "isPrimary", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, 'work', false, now(), now())`,
          `c${randomBytes(9).toString('hex')}`,
          contactId,
          email
        );
      });

    expect(await insert(contactA.id, 'own@address.example')).toBe(1);
    await expect(insert(contactB.id, 'other@address.example')).rejects.toThrow();
  });

  it('THE GUARD: every table carries its own tenant policy, derives one, or is named with a reason', async () => {
    // Two defect shapes are checked, because both have shipped tonight:
    //   1. a policy exists but row level security was never enabled on the
    //      table, so the policy is never consulted and protects nothing;
    //   2. a table has no tenantId column, so the catalog loop neither makes a
    //      policy nor enables RLS - the four child tables were this shape.
    // The allowlist is what makes the check useful: an entry is a decision
    // someone wrote down, and a missing entry is an oversight.
    const allowlist: Record<string, string> = {
      // Intentionally empty. The one entry this list ever had was
      // outbox_messages, a legacy table the datamodel never declared; 20261211180000
      // drops it, so it is gone rather than explained. Add an entry only with the
      // reason a table needs neither a policy nor a parent to derive one from.
    };

    const rows = await owner.$queryRawUnsafe<
      { name: string; rls: boolean; policies: bigint; has_tenant: boolean }[]
    >(`
      SELECT c.relname AS name,
             c.relrowsecurity AS rls,
             (SELECT count(*)::bigint FROM pg_policies p
               WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies,
             EXISTS (SELECT 1 FROM information_schema.columns col
                      WHERE col.table_schema = 'public' AND col.table_name = c.relname
                        AND col.column_name = 'tenantId') AS has_tenant
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND c.relname <> '_prisma_migrations'
       ORDER BY c.relname
    `);

    expect(rows.length).toBeGreaterThan(50);

    const policyWithoutRls = rows.filter((r) => Number(r.policies) > 0 && !r.rls).map((r) => r.name);
    expect(policyWithoutRls, 'tables with a policy but row level security off').toEqual([]);

    const unexplained = rows
      .filter((r) => Number(r.policies) === 0 && allowlist[r.name] === undefined)
      .map((r) => r.name);
    expect(unexplained, 'tables with no policy and no allowlist entry').toEqual([]);
  });

  it('writes an outbox row the tenant that wrote it can see, and no other tenant can', async () => {
    // This is the assertion that was missing. The publisher used to put the
    // tenant only in the headers JSON and leave the tenantId column NULL, which
    // under these policies means two things: the INSERT from the app role is
    // rejected outright, and a row that lands by any other route is invisible to
    // the tenant that wrote it. The write is best-effort in every service that
    // publishes, so the rejection was logged and swallowed and nothing failed.
    const outbox = new OutboxPublisher('crm-service');

    await appClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_tenant_id', $1, true)`, 'tenant-a');
      await outbox.publish(
        tx as never,
        TOPICS.CONTACTS,
        { id: 'contact-outbox-1', action: 'CREATED' },
        { eventType: 'contact.created', tenantId: 'tenant-a', aggregateId: 'contact-outbox-1' }
      );
    });

    const asA = await appClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_tenant_id', $1, true)`, 'tenant-a');
      return tx.$queryRawUnsafe<{ id: string; tenantId: string | null }[]>(
        'SELECT id, "tenantId" FROM "OutboxMessage"'
      );
    });
    expect(asA.length, 'the tenant that wrote the row cannot see it').toBe(1);
    expect(asA[0].tenantId, 'the row landed with no tenant, so no policy can scope it').toBe('tenant-a');

    const asB = await appClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_tenant_id', $1, true)`, 'tenant-b');
      return tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "OutboxMessage"');
    });
    expect(asB, "another tenant can see the row").toEqual([]);

    // And with no tenant bound at all, the row is invisible rather than open.
    const unbound = await appClient.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "OutboxMessage"');
    expect(unbound, 'an unbound session can see the row').toEqual([]);
  });

  it('refuses an outbox row with no tenant and does not come back as success', async () => {
    // The real refusal, through the real policies, with the error the callers
    // are now required to propagate: publishing with no tenant leaves the column
    // NULL, the policy rejects the row, and the caller must see it.
    const outbox = new OutboxPublisher('crm-service');

    await expect(
      appClient.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_tenant_id', $1, true)`, 'tenant-a');
        await outbox.publish(
          tx as never,
          TOPICS.CONTACTS,
          { id: 'contact-outbox-2' },
          { eventType: 'contact.created', tenantId: '' as never, aggregateId: 'contact-outbox-2' }
        );
      })
    ).rejects.toBeInstanceOf(OutboxWriteRefusedError);

    const asA = await appClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_tenant_id', $1, true)`, 'tenant-a');
      return tx.$queryRawUnsafe<{ id: string }[]>('SELECT id FROM "OutboxMessage"');
    });
    expect(asA, 'a refused row must not exist').toEqual([]);
  });

  // the consumer path
  // A Kafka handler has no request. NexusConsumer binds the tenant from the event
  // envelope around each handler with runWithTenant; this is that binding, and it
  // has to reach the same client the routes use. The query below asks for another
  // tenant's rows by id on purpose: the where clause is not what refuses it, the
  // policy is, which is a claim the route cases cannot make.
  it('a consumer bound to tenant B gets no rows for tenant A, even asking for them by tenant id', async () => {
    const activity = await owner.activity.create({
      data: { tenantId: 'tenant-a', ownerId: cuid(), type: 'CALL', subject: 'Keep me' } as never,
    });

    const asB = await runWithTenant('tenant-b', () =>
      scoped.activity.findMany({ where: { tenantId: 'tenant-a' } } as never)
    );
    expect(asB, 'a consumer bound to tenant B must not see tenant A').toEqual([]);

    const asA = await runWithTenant('tenant-a', () =>
      scoped.activity.findMany({ where: { tenantId: 'tenant-a' } } as never)
    );
    expect(asA.length, 'the owning tenant must see its own row').toBe(1);
    expect((asA[0] as { id: string }).id).toBe(activity.id);
  }, 60_000);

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

  /**
   * Rows that existed before the policy did.
   *
   * The owner bypasses RLS, so a row the owner writes is exactly a row the policy
   * has never seen - the shape a live tenant's data has on the day the policy is
   * switched on. Measured on a scratch database before writing this, and asserted
   * here so the deploy-time answer cannot drift: nothing is lost, a row with a
   * stale tenant id is stranded rather than destroyed, and a NULL tenant id is
   * invisible to every tenant session.
   */
  it('keeps a row written before the policy visible to its own tenant and to nobody else', async () => {
    const account = await seedAccount('tenant-a', cuid());
    const pre = await owner.contact.create({
      data: {
        tenantId: 'tenant-a',
        ownerId: 'user-tenant-a',
        accountId: account.id,
        firstName: 'Preseeded',
        lastName: 'Row',
      } as never,
    });

    expect(namesIn((await listContacts('tenant-a')).payload)).toContain('Preseeded');
    expect(namesIn((await listContacts('tenant-b')).payload)).not.toContain('Preseeded');
    // The row still exists: the control hides it from the wrong tenant, it does
    // not delete it.
    expect(await owner.contact.count({ where: { id: pre.id } })).toBe(1);
  });

  it('strands a row whose tenant id matches no real tenant, rather than destroying it', async () => {
    const account = await seedAccount('tenant-ghost', cuid());
    await owner.contact.create({
      data: {
        tenantId: 'tenant-ghost',
        ownerId: 'user-tenant-ghost',
        accountId: account.id,
        firstName: 'Orphan',
        lastName: 'Row',
      } as never,
    });

    // Invisible to every real tenant...
    expect(namesIn((await listContacts('tenant-a')).payload)).not.toContain('Orphan');
    expect(namesIn((await listContacts('tenant-b')).payload)).not.toContain('Orphan');
    // ...and reachable only by a session that claims that exact id, which is what
    // makes a bad backfill recoverable instead of a data-loss event.
    expect(namesIn((await listContacts('tenant-ghost')).payload)).toContain('Orphan');
  });

  it('hides a NULL-tenant outbox row from the app role entirely', async () => {
    await owner.outboxMessage.create({
      data: { topic: 'crm.events', tenantId: null, payload: {}, eventType: 'crm.account.created' } as never,
    });

    // The row exists...
    expect(await owner.outboxMessage.count()).toBeGreaterThan(0);
    // ...and the app role cannot see it with no tenant bound, which is the state
    // the relay would be in if it shared the app role. It does not: it connects as
    // nexus_relay, whose role-scoped policy reads every outbox row.
    expect(await appClient.$queryRawUnsafe('SELECT id FROM "OutboxMessage"')).toEqual([]);
  });

  it('reports a cross-tenant write as zero rows rather than an error', async () => {
    const account = await seedAccount('tenant-a', cuid());
    const victim = await owner.contact.create({
      data: {
        tenantId: 'tenant-a',
        ownerId: 'user-tenant-a',
        accountId: account.id,
        firstName: 'Untouchable',
        lastName: 'Row',
      } as never,
    });

    const scoped = createTenantScopedClient(appClient);
    const deleted = await runInTenantScope({ tenantId: 'tenant-b', userId: 'user-b' }, () =>
      scoped.contact.deleteMany({ where: { id: victim.id } })
    );

    // No throw, no row touched. This is the shape that makes a caller reading
    // "no error" believe it succeeded: 95 of the 100 updateMany/deleteMany call
    // sites in this service do not check the count. The row is still there.
    expect(deleted.count).toBe(0);
    expect(await owner.contact.count({ where: { id: victim.id } })).toBe(1);
  });

  // ── the single-row update/delete-by-id routes, one case per route ──────────
  // These are the calls that were reported as 500s under RLS. They are not: the
  // global handler maps Prisma P2025 to 404 NOT_FOUND. What these cases pin is
  // that answer for a row another tenant owns, and that the row is untouched
  // afterwards. Every case also runs the same request as the owning tenant, so a
  // route that answered 404 to everything could not pass.
  describe('by-id routes as the wrong tenant', () => {
    type Model = 'account' | 'contact' | 'deal' | 'lead' | 'activity' | 'note';
    type Case = {
      label: string;
      model: Model;
      method: 'PATCH' | 'DELETE';
      path: (id: string) => string;
      body?: Record<string, unknown>;
      seed: () => Promise<string>;
    };

    const ownerTable = (model: Model) =>
      (owner as unknown as Record<string, { findUnique: (a: unknown) => Promise<unknown> }>)[model];

    const snapshot = (model: Model, id: string) => ownerTable(model).findUnique({ where: { id } });

    const seedAccountRow = (tenantId: string) =>
      owner.account.create({
        data: { tenantId, ownerId: cuid(), name: `Account ${tenantId}` } as never,
      });

    const seedContactRow = async (tenantId: string) => {
      const account = await seedAccountRow(tenantId);
      return owner.contact.create({
        data: {
          tenantId,
          ownerId: cuid(),
          accountId: account.id,
          firstName: 'Keep',
          lastName: 'Me',
        } as never,
      });
    };

    const seedDealRow = async (tenantId: string) => {
      const account = await seedAccountRow(tenantId);
      const pipeline = await owner.pipeline.create({
        data: { tenantId, name: `Pipeline ${tenantId}` } as never,
      });
      const stage = await owner.stage.create({
        data: { tenantId, pipelineId: pipeline.id, name: 'Qualify', order: 0 } as never,
      });
      const otherStage = await owner.stage.create({
        data: { tenantId, pipelineId: pipeline.id, name: 'Propose', order: 1 } as never,
      });
      const deal = await owner.deal.create({
        data: {
          tenantId,
          ownerId: cuid(),
          accountId: account.id,
          pipelineId: pipeline.id,
          stageId: stage.id,
          name: `Deal ${tenantId}`,
          competitors: [],
        } as never,
      });
      return { deal, otherStage };
    };

    const seedLeadRow = (tenantId: string) =>
      owner.lead.create({
        data: { tenantId, ownerId: cuid(), firstName: 'Keep', lastName: 'Me' } as never,
      });

    // The owner has to be the caller, for the same reason the note below sets its
    // author to the caller: record-write scope compares the row's ownerId with the
    // token's sub, so an activity owned by a cuid nobody holds is not a realistic
    // record and the positive control would be asserting that a row no one owns
    // can be edited by anyone.
    const seedActivityRow = (tenantId: string, ownerId: string = `user-${tenantId}`) =>
      owner.activity.create({
        data: { tenantId, ownerId, type: 'CALL', subject: 'Keep me' } as never,
      });

    // The author has to be the caller: the route refuses an edit by anyone else
    // before it looks at tenancy, so the positive control would never run.
    const seedNoteRow = (tenantId: string) =>
      owner.note.create({
        data: { tenantId, authorId: `user-${tenantId}`, content: 'Keep me' } as never,
      });

    const cases: Case[] = [
      {
        label: 'PATCH /api/v1/accounts/:id',
        model: 'account',
        method: 'PATCH',
        path: (id) => `/api/v1/accounts/${id}`,
        body: { name: 'Hijacked' },
        seed: async () => (await seedAccountRow('tenant-a')).id,
      },
      {
        label: 'DELETE /api/v1/accounts/:id',
        model: 'account',
        method: 'DELETE',
        path: (id) => `/api/v1/accounts/${id}`,
        seed: async () => (await seedAccountRow('tenant-a')).id,
      },
      {
        label: 'PATCH /api/v1/contacts/:id',
        model: 'contact',
        method: 'PATCH',
        path: (id) => `/api/v1/contacts/${id}`,
        body: { firstName: 'Hijacked' },
        seed: async () => (await seedContactRow('tenant-a')).id,
      },
      {
        label: 'DELETE /api/v1/contacts/:id',
        model: 'contact',
        method: 'DELETE',
        path: (id) => `/api/v1/contacts/${id}`,
        seed: async () => (await seedContactRow('tenant-a')).id,
      },
      {
        label: 'PATCH /api/v1/deals/:id',
        model: 'deal',
        method: 'PATCH',
        path: (id) => `/api/v1/deals/${id}`,
        body: { name: 'Hijacked' },
        seed: async () => (await seedDealRow('tenant-a')).deal.id,
      },
      {
        label: 'DELETE /api/v1/deals/:id',
        model: 'deal',
        method: 'DELETE',
        path: (id) => `/api/v1/deals/${id}`,
        seed: async () => (await seedDealRow('tenant-a')).deal.id,
      },
      {
        label: 'PATCH /api/v1/leads/:id',
        model: 'lead',
        method: 'PATCH',
        path: (id) => `/api/v1/leads/${id}`,
        body: { firstName: 'Hijacked' },
        seed: async () => (await seedLeadRow('tenant-a')).id,
      },
      {
        label: 'DELETE /api/v1/leads/:id',
        model: 'lead',
        method: 'DELETE',
        path: (id) => `/api/v1/leads/${id}`,
        seed: async () => (await seedLeadRow('tenant-a')).id,
      },
      {
        label: 'PATCH /api/v1/activities/:id',
        model: 'activity',
        method: 'PATCH',
        path: (id) => `/api/v1/activities/${id}`,
        body: { subject: 'Hijacked' },
        seed: async () => (await seedActivityRow('tenant-a')).id,
      },
      {
        label: 'DELETE /api/v1/activities/:id',
        model: 'activity',
        method: 'DELETE',
        path: (id) => `/api/v1/activities/${id}`,
        seed: async () => (await seedActivityRow('tenant-a')).id,
      },
      {
        label: 'PATCH /api/v1/notes/:id',
        model: 'note',
        method: 'PATCH',
        path: (id) => `/api/v1/notes/${id}`,
        body: { content: 'Hijacked' },
        seed: async () => (await seedNoteRow('tenant-a')).id,
      },
      {
        label: 'DELETE /api/v1/notes/:id',
        model: 'note',
        method: 'DELETE',
        path: (id) => `/api/v1/notes/${id}`,
        seed: async () => (await seedNoteRow('tenant-a')).id,
      },
    ];

    // The owning tenant's control for a delete. Archiving files a recycle-bin row
    // through the internal surface, which needs INTERNAL_SERVICE_TOKEN; a harness
    // without it gets 502 RECYCLE_FILING_FAILED. That is an environment gap, not a
    // tenancy answer, so it is the one non-2xx allowed here - and it still proves
    // the owner was not refused with a not-found.
    const ownerDeleteControl = (response: { statusCode: number; payload: string }, label: string) => {
      if (response.statusCode === 502) {
        expect(response.payload, `${label}: the only tolerated failure is the recycle filing`).toContain(
          'RECYCLE_FILING_FAILED'
        );
        return;
      }
      expect(response.statusCode, `${label}: ${response.payload.slice(0, 200)}`).toBeLessThan(400);
    };

    const notFound = (response: { statusCode: number; payload: string }, label: string) => {
      expect(response.statusCode, `${label}: ${response.payload}`).toBe(404);
      expect(response.payload, `${label} must not be an internal error`).not.toContain('INTERNAL_ERROR');
      // Fastify's own "Route ... not found" is a 404 that says nothing about the
      // row, so the envelope has to be the error handler's.
      expectNotRouteMiss(response, label);
      const body = JSON.parse(response.payload) as { error?: { code?: string } };
      expect(body.error?.code, `${label}: ${response.payload}`).toBe('NOT_FOUND');
    };

    for (const c of cases) {
      it(`${c.label} as another tenant answers 404 and leaves the row alone`, async () => {
        const id = await c.seed();
        const before = await snapshot(c.model, id);
        expect(before, 'the fixture must exist').not.toBeNull();

        notFound(
          await app.inject({
            method: c.method,
            url: c.path(id),
            headers: { authorization: tokenFor('tenant-b') },
            ...(c.body ? { payload: c.body } : {}),
          }),
          c.label
        );

        expect(await snapshot(c.model, id), `${c.label} must leave the row untouched`).toEqual(before);

        const own = await app.inject({
          method: c.method,
          url: c.path(id),
          headers: { authorization: tokenFor('tenant-a') },
          ...(c.body ? { payload: c.body } : {}),
        });
        if (c.method === 'DELETE') {
          ownerDeleteControl(own, `${c.label}, owning tenant`);
        } else {
          expect(
            own.statusCode,
            `${c.label}: the owning tenant must succeed, got ${own.statusCode} ${own.payload.slice(0, 200)}`
          ).toBeLessThan(400);
        }
      }, 60_000);
    }


    /**
     * The case the write guard exists for, which the cross-tenant tests do not
     * cover: the caller and the record are in the SAME tenant, and the caller's
     * scope is what decides.
     *
     * A narrow user (activities:*:own) may not edit a colleague's activity; the
     * same write by a user holding the unscoped grant, which resolves to scope
     * 'all', succeeds. Two assertions, and the second is the one that proves the
     * guard is a scope check rather than a blanket refusal.
     */
    const tokenWith = (tenantId: string, permissions: string[]) =>
      `Bearer ${jwt().sign({
        sub: `user-${tenantId}`,
        tenantId,
        email: 'agent@example.com',
        roles: ['SALES_REP'],
        permissions,
      })}`;

    it('scopes an activity write by the caller\'s grant: own is refused on a colleague\'s record, all succeeds on the same row', async () => {
      // Sharing has to admit the caller first, or the refusal would come from the
      // sharing check and this would not be a scope test at all. One row makes the
      // activity module readable and writable tenant-wide; the scope is what is
      // left to decide.
      await owner.orgWideDefault.create({
        data: {
          tenantId: 'tenant-a',
          module: 'activity',
          accessLevel: 'PUBLIC_READ_WRITE',
          grantHierarchyAccess: false,
        } as never,
      });
      const id = (await seedActivityRow('tenant-a', 'user-someone-else')).id;

      const narrow = await app.inject({
        method: 'PATCH',
        url: `/api/v1/activities/${id}`,
        headers: {
          authorization: tokenWith('tenant-a', [
            'activities:read:own',
            'activities:create:own',
            'activities:update:own',
          ]),
        },
        payload: { subject: 'Hijacked by a colleague' },
      });
      expect(narrow.statusCode, `a narrow caller must be refused, got ${narrow.statusCode} ${narrow.payload.slice(0, 200)}`).toBe(403);
      expect(narrow.payload).toContain('ownership scope');
      const untouched = await owner.activity.findFirst({ where: { id }, select: { subject: true } });
      expect(untouched?.subject, 'the refused write must not have landed').toBe('Keep me');

      const wide = await app.inject({
        method: 'PATCH',
        url: `/api/v1/activities/${id}`,
        headers: { authorization: tokenFor('tenant-a') },
        payload: { subject: 'Edited by a full-scope colleague' },
      });
      expect(wide.statusCode, `a full-scope caller must succeed, got ${wide.statusCode} ${wide.payload.slice(0, 200)}`).toBeLessThan(400);
      const edited = await owner.activity.findFirst({ where: { id }, select: { subject: true } });
      expect(edited?.subject).toBe('Edited by a full-scope colleague');
    }, 60_000);

    // ── the same routes as reads ────────────────────────────────────────────
    // A cross-tenant write is a refusal; a cross-tenant read is a leak, so the read
    // half is the one that has to be measured rather than argued from the write
    // half. Same six families, same harness, same route-miss guard.
    const readCases: { label: string; model: Model; path: (id: string) => string; seed: () => Promise<string> }[] = [
      { label: 'GET /api/v1/accounts/:id', model: 'account', path: (id) => `/api/v1/accounts/${id}`, seed: async () => (await seedAccountRow('tenant-a')).id },
      { label: 'GET /api/v1/contacts/:id', model: 'contact', path: (id) => `/api/v1/contacts/${id}`, seed: async () => (await seedContactRow('tenant-a')).id },
      { label: 'GET /api/v1/deals/:id', model: 'deal', path: (id) => `/api/v1/deals/${id}`, seed: async () => (await seedDealRow('tenant-a')).deal.id },
      { label: 'GET /api/v1/leads/:id', model: 'lead', path: (id) => `/api/v1/leads/${id}`, seed: async () => (await seedLeadRow('tenant-a')).id },
      { label: 'GET /api/v1/activities/:id', model: 'activity', path: (id) => `/api/v1/activities/${id}`, seed: async () => (await seedActivityRow('tenant-a')).id },
      { label: 'GET /api/v1/notes/:id', model: 'note', path: (id) => `/api/v1/notes/${id}`, seed: async () => (await seedNoteRow('tenant-a')).id },
    ];

    for (const c of readCases) {
      it(`${c.label} as another tenant does not return the row`, async () => {
        const id = await c.seed();
        const wrong = await app.inject({
          method: 'GET',
          url: c.path(id),
          headers: { authorization: tokenFor('tenant-b') },
        });
        expectNotRouteMiss(wrong, c.label);
        // Measured, not assumed: the read path may answer 404 NOT_FOUND or a 200
        // carrying no row. Both are acceptable; returning the row is not. What is
        // asserted is that the row's id is not in the response and the status is
        // not a success that carries data.
        if (wrong.statusCode === 200) {
          expect(wrong.payload, `${c.label}: a 200 must not carry the row`).not.toContain(id);
        } else {
          expect(wrong.statusCode, `${c.label}: ${wrong.payload}`).toBe(404);
        }

        const own = await app.inject({
          method: 'GET',
          url: c.path(id),
          headers: { authorization: tokenFor('tenant-a') },
        });
        expectNotRouteMiss(own, `${c.label}, owning tenant`);
        expect(own.statusCode, `${c.label}: the owning tenant must get the row, got ${own.statusCode} ${own.payload.slice(0, 200)}`).toBe(200);
        expect(own.payload, `${c.label}: the owning tenant must get the row`).toContain(id);
      }, 60_000);
    }

    it('PATCH /api/v1/deals/:id/stage as another tenant answers 404 and leaves the stage alone', async () => {
      const { deal, otherStage } = await seedDealRow('tenant-a');
      const before = await snapshot('deal', deal.id);
      notFound(
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/deals/${deal.id}/stage`,
          headers: { authorization: tokenFor('tenant-b') },
          payload: { stageId: otherStage.id },
        }),
        'move deal stage'
      );
      expect(await snapshot('deal', deal.id), 'the stage must be untouched').toEqual(before);

      // Not "must succeed": past the tenant lookup this route asks for blueprint
      // validation, which is not configured in this harness, so the owning tenant
      // gets 422 BUSINESS_RULE_VIOLATION. What the control has to show is that the
      // owner got past the lookup, i.e. that the answer is not a not-found.
      const own = await app.inject({
        method: 'PATCH',
        url: `/api/v1/deals/${deal.id}/stage`,
        headers: { authorization: tokenFor('tenant-a') },
        payload: { stageId: otherStage.id },
      });
      expect(own.statusCode, `move deal stage, owning tenant: ${own.payload}`).not.toBe(404);
    }, 60_000);

    it('PATCH /api/v1/deals/:id/meddic as another tenant answers 404 and leaves the data alone', async () => {
      const { deal } = await seedDealRow('tenant-a');
      const before = await snapshot('deal', deal.id);
      const meddic = {
        metrics: { score: 1, notes: 'hijacked' },
        economicBuyer: { identified: true, notes: 'hijacked' },
        decisionCriteria: { score: 1, notes: 'hijacked' },
        decisionProcess: { score: 1, notes: 'hijacked' },
        paperProcess: { score: 1, notes: 'hijacked' },
        identifyPain: { score: 1, notes: 'hijacked' },
        champion: { identified: true, notes: 'hijacked' },
        competition: { identified: true, notes: 'hijacked' },
        totalScore: 1,
      };
      // A complete body: the route validates before it looks anything up, so a
      // partial one answers 422 and never reaches the tenancy question.
      notFound(
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/deals/${deal.id}/meddic`,
          headers: { authorization: tokenFor('tenant-b') },
          payload: meddic,
        }),
        'meddic'
      );
      expect(await snapshot('deal', deal.id), 'the meddic data must be untouched').toEqual(before);

      const own = await app.inject({
        method: 'PATCH',
        url: `/api/v1/deals/${deal.id}/meddic`,
        headers: { authorization: tokenFor('tenant-a') },
        payload: meddic,
      });
      expect(own.statusCode, `meddic, owning tenant: ${own.payload.slice(0, 200)}`).toBeLessThan(400);
    }, 60_000);

    for (const outcome of ['won', 'lost'] as const) {
      it(`POST /api/v1/deals/:id/${outcome} as another tenant answers 404 and leaves the deal alone`, async ({ onTestFinished }) => {
        const { deal } = await seedDealRow('tenant-a');
        const before = await snapshot('deal', deal.id);
        const terminal = await owner.stage.create({
          data: { tenantId: 'tenant-a', pipelineId: deal.pipelineId, name: outcome, order: 2,
            isWon: outcome === 'won', isLost: outcome === 'lost' },
        });
        // This suite runs PostgreSQL without a Blueprint HTTP server. Keep the actual
        // stage lookup, tenant policies, transaction and persisted outcome in scope.
        const validate = vi.spyOn(blueprint, 'assertValidStageTransition').mockResolvedValue(undefined);
        onTestFinished(() => { validate.mockRestore(); });
        const body = outcome === 'won' ? { amount: 1 } : { reason: 'hijacked' };
        notFound(
          await app.inject({
            method: 'POST',
            url: `/api/v1/deals/${deal.id}/${outcome}`,
            headers: { authorization: tokenFor('tenant-b') },
            payload: body,
          }),
          `mark ${outcome}`
        );
        expect(await snapshot('deal', deal.id), `mark ${outcome} must leave the deal untouched`).toEqual(before);
        expect(validate).not.toHaveBeenCalled();

        const own = await app.inject({
          method: 'POST',
          url: `/api/v1/deals/${deal.id}/${outcome}`,
          headers: { authorization: tokenFor('tenant-a') },
          payload: body,
        });
        expect(own.statusCode, `mark ${outcome}, owning tenant: ${own.payload.slice(0, 200)}`).toBeLessThan(400);
        expect(validate.mock.calls[0]?.slice(0, 4)).toEqual(['tenant-a', deal.pipelineId, deal.stageId, terminal.id]);
        expect(await snapshot('deal', deal.id)).toMatchObject({ status: outcome.toUpperCase(), stageId: terminal.id });
      }, 60_000);
    }
  });
});
