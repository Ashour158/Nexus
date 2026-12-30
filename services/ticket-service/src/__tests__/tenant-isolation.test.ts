/**
 * The gate for wiring a service: the ticket API, running as the non-owner role
 * with RLS enforced, must show tenant A its own ticket and hide tenant B's.
 *
 * This drives the real Fastify app with the real routes and the real database
 * user the deploy uses (`nexus_isolation_probe`, NOSUPERUSER NOBYPASSRLS). The
 * wiring under test is the same two lines `services/ticket-service/src/index.ts`
 * now uses: `createTenantScopedClient(prisma)` and `enterTenantScope()` in the
 * preHandler.
 *
 * The negative control is the first test: the same app role with no tenant in
 * scope returns zero rows. If the wiring is removed, the API returns empty lists
 * instead of the tenant's data, which is the production bug this fixes.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createService,
  createTenantScopedClient,
  enterTenantScope,
  globalErrorHandler,
} from '@nexus/service-utils';
import { PrismaClient } from '../../../../node_modules/.prisma/ticket-client/index.js';
import { resetDatabase } from '@nexus/testing';
import { createTicketsService } from '../services/tickets.service.js';
import { registerTicketRoutes } from '../routes/tickets.routes.js';
import { createCsatService } from '../services/csat.service.js';
import { registerCsatRoutes } from '../routes/csat.routes.js';

const OWNER_URL = process.env.NEXUS_TEST_ISOLATION_DATABASE_URL ?? '';
const APP_URL = process.env.NEXUS_TEST_ISOLATION_APP_DATABASE_URL ?? '';
const JWT_SECRET = 'test-secret-value-that-is-long-enough-32';

function describeWithDb(name: string, url: string, fn: () => void): void {
  if (url) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(`[tenant-isolation] skipping "${name}": no database configured`);
  describe.skip(name, fn);
}

const producer = { publish: async () => ({ ok: true }), connect: async () => {}, disconnect: async () => {} };

describeWithDb('ticket API under RLS', OWNER_URL && APP_URL, () => {
  let owner: PrismaClient;
  let app!: Awaited<ReturnType<typeof createService>>;
  let appClient: PrismaClient;

  beforeAll(async () => {
    process.env.AUDIT_TRAIL = 'off';
    process.env.LOG_LEVEL = 'silent';
    owner = new PrismaClient({ datasources: { db: { url: OWNER_URL } }, log: ['error'] });
    appClient = new PrismaClient({ datasources: { db: { url: APP_URL } }, log: ['error'] });

    app = await createService({
      name: 'ticket-service-rls-test',
      port: 0,
      jwtSecret: JWT_SECRET,
      corsOrigins: ['http://localhost:3000'],
    });
    app.setErrorHandler(globalErrorHandler);

    // The wiring under test, identical to src/index.ts.
    const scoped = createTenantScopedClient(appClient);
    app.addHook('preHandler', async (request) => {
      const user = (request as unknown as { user?: { tenantId?: string; sub?: string } }).user;
      if (user?.tenantId) enterTenantScope({ tenantId: user.tenantId, userId: user.sub });
    });
    const tickets = createTicketsService(scoped as never, producer as never, appClient as never);
    await registerTicketRoutes(app, tickets);
    // Same wiring as src/index.ts: the public token path uses the raw client and
    // binds app.csat_token; authenticated reads go through the scoped client.
    await registerCsatRoutes(app, tickets, createCsatService(scoped as never, appClient as never));
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await appClient?.$disconnect();
    await owner?.$disconnect();
  });

  // Truncated as the owner, which the policies do not apply to. The table list
  // comes from the catalog, so this suite runs on any revision of the ticket
  // schema instead of only the one that happened to exist when it was written.
  // TenantProbe is left alone: the cross-service probe suite creates it in this
  // same database. The order, the lock_timeout and the retry are the shared
  // helper's, the same ones the crm suite resets with.
  beforeEach(async () => {
    await resetDatabase(owner, { exclude: ['TenantProbe'] });
  });

  // Typed locally: @fastify/jwt decorates the instance at runtime, and this
  // package does not declare it (see scripts/check-test-deps.mjs).
  const jwt = () => (app as unknown as { jwt: { sign: (payload: object) => string } }).jwt;

  const tokenFor = (tenantId: string) =>
    `Bearer ${jwt().sign({
      sub: `user-${tenantId}`,
      tenantId,
      email: 'agent@example.com',
      roles: ['ADMIN'],
      permissions: ['tickets:read', 'tickets:create', 'tickets:update'],
    })}`;

  const createTicket = (tenantId: string, subject: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/tickets',
      headers: { authorization: tokenFor(tenantId) },
      payload: { subject },
    });

  const listTickets = (tenantId: string) =>
    app.inject({ method: 'GET', url: '/api/v1/tickets', headers: { authorization: tokenFor(tenantId) } });

  it('serializes service postings, scopes the evidence and reverses only once', async () => {
    const ticket = (await createTicket('tenant-a', 'Service delivery')).json().data;
    const url = '/api/v1/tickets/' + ticket.id + '/service-ledger';
    const grant = (tenantId: string, extra: string[]) => 'Bearer ' + jwt().sign({
      sub: 'controller', tenantId, roles: ['ADMIN'], email: 'finance@example.invalid',
      permissions: ['tickets:read', 'billing:read', ...extra],
    });
    const reader = grant('tenant-a', []);
    const writer = grant('tenant-a', ['tickets:update', 'billing:manage']);
    const foreign = grant('tenant-b', ['tickets:update', 'billing:manage']);
    const read = (authorization: string) => app.inject({ method: 'GET', url, headers: { authorization } });
    const post = (payload: object, authorization = writer) => app.inject({ method: 'POST', url, headers: { authorization }, payload });
    const expense = { requestId: randomUUID(), category: 'LABOR', sourceLine: 'GL-177/1', amount: '12.345', currency: 'KWD' };
    expect((await read(tokenFor('tenant-a'))).statusCode).toBe(403);
    expect((await read(foreign)).statusCode).toBe(404);
    expect((await post(expense, foreign)).statusCode).toBe(404);
    expect((await post(expense, reader)).statusCode).toBe(403);
    const pair = await Promise.all([post(expense), post(expense)]);
    expect(pair.map(res => res.statusCode).sort()).toEqual([200, 201]);
    const original = pair[0].json().data.id;
    expect(pair[1].json().data.id).toEqual(original);
    expect((await post({ ...expense, amount: '12.346' })).statusCode).toBe(409);
    expect((await post({ ...expense, sourceLine: 'gl-177/1', requestId: randomUUID() })).statusCode).toBe(409);
    expect((await post({ ...expense, category: 'REVENUE', amount: '16', sourceLine: 'GL-178/1', requestId: randomUUID() })).statusCode).toBe(201);
    const statement = (await read(reader)).json().data;
    expect(statement.totals).toEqual([{ currency: 'KWD', revenue: '16.000', costs: '12.345', contribution: '3.655' }]);
    expect(statement.breakdown).toEqual([{ currency: 'KWD', marginPercent: '22.84', costLines: [{ category: 'LABOR', amount: '12.345' }] }]);
    expect(statement.entries).toHaveLength(2);
    expect(statement.entries[0].actorId).toBe('controller');
    expect(await appClient.ticketServiceEntry.count()).toBe(0);
    const reviewer = 'Bearer ' + jwt().sign({
      sub: 'independent', tenantId: 'tenant-a', roles: ['FINANCE'], email: 'controller@example.invalid',
      permissions: ['tickets:read', 'tickets:update', 'billing:read', 'billing:manage'],
    });
    const review = (authorization: string) => app.inject({
      method: 'POST', url: url + '/labor-reviews', headers: { authorization },
      payload: { entryId: original, shiftLine: 'PAY-1', rateReference: 'Q1-2025', overheadPolicy: 'OH-15',
        minutes: 90, workDate: '2025-01-01', hourlyRate: '8.230', currency: 'KWD', overheadBps: 1500, verified: true },
    });
    expect((await review(writer)).statusCode).toBe(403);
    expect((await review(foreign)).statusCode).toBe(404);
    expect((await review(reviewer)).statusCode).toBe(201);
    expect(await appClient.serviceLaborReview.count()).toBe(0);
    expect((await read(reader)).json().data.allocations[0]).toMatchObject({
      currency: 'KWD', reviewed: 1, lines: 1, overhead: '1.852', afterOverhead: '1.803',
    });
    const reverse = { requestId: randomUUID(), reversalOfId: original, reason: 'Wrong cost center' };
    const attempts = await Promise.all([post(reverse), post({ ...reverse, requestId: randomUUID() })]);
    expect(attempts.map(res => res.statusCode).sort()).toEqual([201, 409]);
    const reversal = attempts.find(res => res.statusCode === 201)!.json().data.id;
    expect((await post({ ...reverse, reversalOfId: reversal, requestId: randomUUID() })).statusCode).toBe(404);
    const final = (await read(reader)).json().data;
    expect(final.totals[0]).toEqual({ currency: 'KWD', costs: '0.000', revenue: '16.000', contribution: null });
    expect(final.breakdown).toEqual([{ currency: 'KWD', marginPercent: null, costLines: [{ category: 'LABOR', amount: '0.000' }] }]);
    expect(final.allocations[0]).toMatchObject({ reviewed: 0, lines: 0, overhead: null, afterOverhead: null });
    expect((await review(reviewer)).statusCode).toBe(404);
    expect(final.entries).toHaveLength(3);
    expect(final.entries).toContainEqual(expect.objectContaining({ reason: reverse.reason, sourceLine: expense.sourceLine }));
    expect((await read(foreign)).statusCode).toBe(404);
  });

  it('NEGATIVE CONTROL: the app role with no tenant bound sees nothing', async () => {
    const rows = await appClient.$queryRawUnsafe('SELECT id FROM "Ticket"');
    expect(rows).toEqual([]);
  });

  it('writes through the API as tenant A and reads it back as tenant A', async () => {
    const created = await createTicket('tenant-a', 'Printer is offline');
    expect(created.statusCode, created.payload).toBe(201);

    const listed = await listTickets('tenant-a');
    expect(listed.statusCode).toBe(200);
    const body = JSON.parse(listed.payload);
    const subjects = (body.data ?? body.tickets ?? []).map((t: { subject: string }) => t.subject);
    expect(subjects).toContain('Printer is offline');
  });

  it("never shows tenant A's ticket to tenant B", async () => {
    await createTicket('tenant-a', 'Confidential refund request');

    const asB = await listTickets('tenant-b');
    expect(asB.statusCode).toBe(200);
    const body = JSON.parse(asB.payload);
    const rows = body.data ?? body.tickets ?? [];
    expect(rows).toEqual([]);
  });

  it('keeps each tenant to its own row when both have tickets', async () => {
    await createTicket('tenant-a', 'A ticket');
    await createTicket('tenant-b', 'B ticket');

    const asA = JSON.parse((await listTickets('tenant-a')).payload);
    const asB = JSON.parse((await listTickets('tenant-b')).payload);
    const subjectsA = (asA.data ?? asA.tickets ?? []).map((t: { subject: string }) => t.subject);
    const subjectsB = (asB.data ?? asB.tickets ?? []).map((t: { subject: string }) => t.subject);

    expect(subjectsA).toEqual(['A ticket']);
    expect(subjectsB).toEqual(['B ticket']);
  });

  /**
   * The public CSAT link. This is the one route in the service with no JWT: the
   * customer clicks a link in an email and has no account, so the single-use
   * expiring token is the credential. The policy added in
   * 20261211130000_csat_public_token_policy admits exactly the row that token
   * names, and the assertions below are what makes that policy worth having:
   * unset, empty and non-matching all admit nothing, while a second tenant's
   * valid token still works.
   */
  describe('public CSAT link as the non-owner role', () => {
    const tokenA = 'csatTokenForTenantA000000000000000';
    const tokenB = 'csatTokenForTenantB111111111111111';
    const tokenNone = 'csatTokenThatMatchesNoRow222222222222';

    async function seedSurvey(tenantId: string, token: string) {
      const ticket = await owner.ticket.create({
        data: {
          tenantId,
          number: `T-${Math.floor(Math.random() * 1_000_000)}`,
          subject: `Survey ticket ${tenantId}`,
          channel: 'EMAIL',
          requesterEmail: 'customer@example.com',
        } as never,
      });
      return owner.csatSurvey.create({
        data: {
          tenantId,
          ticketId: ticket.id,
          token,
          status: 'SENT',
          expiresAt: new Date(Date.now() + 86_400_000),
        } as never,
      });
    }

    const respond = (token: string, score = 5) =>
      app.inject({ method: 'POST', url: `/api/v1/csat/respond/${token}`, payload: { score } });

    it('records an answer for tenant A with no Authorization header at all', async () => {
      await seedSurvey('tenant-a', tokenA);
      const res = await respond(tokenA, 4);
      expect(res.statusCode, res.payload).toBe(200);
      const row = await owner.csatSurvey.findUnique({ where: { token: tokenA } });
      expect(row?.status).toBe('RESPONDED');
      expect(row?.score).toBe(4);
    });

    it("records an answer for tenant B's token too, so the policy scopes by token and not by luck", async () => {
      await seedSurvey('tenant-a', tokenA);
      await seedSurvey('tenant-b', tokenB);
      expect((await respond(tokenB, 3)).statusCode).toBe(200);
      const a = await owner.csatSurvey.findUnique({ where: { token: tokenA } });
      const b = await owner.csatSurvey.findUnique({ where: { token: tokenB } });
      expect(a?.status).toBe('SENT');
      expect(b?.status).toBe('RESPONDED');
    });

    it('answers nothing when the token setting is unset (fails closed)', async () => {
      await seedSurvey('tenant-a', tokenA);
      const rows = await appClient.$queryRawUnsafe('SELECT id FROM "CsatSurvey"');
      expect(rows).toEqual([]);
    });

    it('answers nothing when the token setting is empty (fails closed)', async () => {
      await seedSurvey('tenant-a', tokenA);
      const rows = await appClient.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.csat_token', '', true)`);
        return tx.$queryRawUnsafe('SELECT id FROM "CsatSurvey"');
      });
      expect(rows).toEqual([]);
    });

    it('answers nothing for a token that matches no row, and the route returns 404', async () => {
      await seedSurvey('tenant-a', tokenA);
      const res = await respond(tokenNone);
      expect(res.statusCode).toBe(404);
      const row = await owner.csatSurvey.findUnique({ where: { token: tokenA } });
      expect(row?.status).toBe('SENT');
    });

    it("cannot read tenant A's survey with tenant B's token", async () => {
      await seedSurvey('tenant-a', tokenA);
      const rows = await appClient.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.csat_token', $1, true)`, tokenB);
        return tx.$queryRawUnsafe('SELECT id, "tenantId" FROM "CsatSurvey"');
      });
      expect(rows).toEqual([]);
    });
  });
});
