import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { buildTicketApp, resetTicketDb, type TicketTestApp } from './support/ticket-app.js';
import { describeWithDb, authHeader, TENANT_A, TENANT_B, TICKET_DB_URL } from './support/harness.js';

describeWithDb('Ticket deadline queue and transactional dispatch', TICKET_DB_URL, () => {
  let ctx: TicketTestApp;
  beforeAll(async () => { ctx = await buildTicketApp(); });
  afterAll(async () => { await ctx.close(); });
  beforeEach(async () => { await resetTicketDb(ctx.prisma); });

  it('finds a late ticket behind 500 newer resolutions and excludes paused timers from urgency', async () => {
    const tenantId = TENANT_A;
    const old = new Date('2020-01-01');
    const row = { tenantId, subject: 'First reply', firstResponseDueAt: old, createdAt: old };
    await ctx.prisma.ticket.createMany({ data: [
      { ...row, number: '1', id: 'late', requesterEmail: 'private@example.test' },
      { ...row, number: '2', id: 'paused', slaPausedAt: old },
      { ...row, number: '3', id: 'deleted', deletedAt: old },
      { ...row, number: '4', id: 'other', tenantId: TENANT_B },
      ...Array.from({ length: 500 }, (_, i) => ({ tenantId, subject: 'Done', status: 'RESOLVED' as const, number: 'R'+i })),
    ] });
    const url = '/api/v1/tickets/deadline-queue?limit=1';
    const headers = authHeader(ctx.app, { roles: ['SUPPORT'], permissions: ['tickets:read'] });
    const first = await ctx.app.inject({ method: 'GET', url, headers });
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toMatchObject({ scope: 'tenant', total: 2, attention: 1, nextPage: 2, items: [{ id: 'late', urgency: 4 }] });
    expect(first.body).not.toContain('private@example.test');
    const next = await ctx.app.inject({ method: 'GET', url: url + '&page=2', headers });
    expect(next.json().data).toMatchObject({ nextPage: null, items: [{ id: 'paused', urgency: 1 }] });
    const denied = await ctx.app.inject({ method: 'GET', url, headers: authHeader(ctx.app, { roles: ['REP'], permissions: [] }) });
    expect(denied.statusCode).toBe(403);
  });

  it('commits once via outbox and rolls back a write if its event cannot be recorded', async () => {
    const create = () => ctx.app.inject({ method: 'POST', url: '/api/v1/tickets', headers: authHeader(ctx.app),
      payload: { subject: 'Printer problem', priority: 'HIGH', channel: 'EMAIL' } });
    await ctx.prisma.$executeRaw`ALTER TABLE "OutboxMessage" ADD CONSTRAINT reject_create CHECK ("eventType" <> 'ticket.created')`;
    try {
      expect((await create()).statusCode).toBeGreaterThanOrEqual(400);
      expect(await ctx.prisma.ticket.count()).toBe(0);
      expect(await ctx.prisma.ticketEvent.count()).toBe(0);
    } finally {
      await ctx.prisma.$executeRaw`ALTER TABLE "OutboxMessage" DROP CONSTRAINT reject_create`;
    }
    const accepted = await create();
    expect(accepted.statusCode).toBe(201);
    const id = accepted.json().data.id;
    expect(ctx.producer.published).toEqual([]);
    expect(await ctx.prisma.outboxMessage.findMany()).toMatchObject([{
      aggregateId: id, tenantId: TENANT_A, status: 'PENDING', eventType: 'ticket.created', payload: { ticketId: id },
    }]);
  });

  it('requires finance verification and permits a single three-decimal posting per verified source', async () => {
    const ticket = await ctx.prisma.ticket.create({ data: { tenantId: TENANT_A, number: '1', subject: 'Repair' } });
    const url = '/api/v1/tickets/' + ticket.id + '/service-ledger';
    const headers = authHeader(ctx.app, { roles: ['FINANCE'], permissions: ['tickets:read', 'tickets:update', 'billing:read', 'billing:manage'] });
    const line = { category: 'LABOR', currency: 'KWD', amount: '12.345', sourceLine: 'DESK:SHEET-1' };
    const grant = { ...line, serviceCaseRef: 'ORG1/CASE-02', verified: true };
    const authorize = (as = headers) => ctx.app.inject({ method: 'POST', url: url + '/authorizations', headers: as, payload: grant });
    const post = (payload: Record<string, unknown>) => ctx.app.inject({ method: 'POST', url, headers, payload });
    expect((await authorize(authHeader(ctx.app, { roles: ['SUPPORT'], permissions: ['tickets:read', 'tickets:update'] }))).statusCode).toBe(403);
    expect((await post({ ...line, requestId: randomUUID() })).statusCode).toBe(422);
    const [a, b] = await Promise.all([authorize(), authorize()]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    const body = { ...line, workAuthorizationId: a.json().data.id, requestId: randomUUID() };
    expect((await post({ ...body, amount: '12.344' })).statusCode).toBe(409);
    const result = await Promise.all([post(body), post({ ...body, requestId: randomUUID() })]);
    expect(result.map(r => r.statusCode).sort()).toEqual([201, 409]);
    const statement = async () => (await ctx.app.inject({ method: 'GET', url, headers })).json().data;
    expect((await statement()).bySource).toEqual([{ source: 'DESK', currency: 'KWD', labor: '12.345',
      revenue: '0.000', costs: '12.345', contribution: null, marginPercent: null }]);
    const reversal = { reversalOfId: result.find(r => r.statusCode === 201)!.json().data.id, reason: 'Correct labor', requestId: randomUUID() };
    expect((await post(reversal)).statusCode).toBe(201);
    expect((await post(reversal)).statusCode).toBe(200);
    expect((await post({ ...reversal, requestId: randomUUID() })).statusCode).toBe(409);
    expect((await post({ ...body, requestId: randomUUID() })).statusCode).toBe(409);
    expect(await ctx.prisma.ticketServiceEntry.count()).toBe(2);
    expect((await statement()).bySource).toEqual([]);
  });
});
