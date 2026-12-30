/**
 * CSAT: prove a resolved ticket produces a survey, that the customer can answer
 * it without an account, and that the report reflects the answer.
 *
 * Every step goes through HTTP on the real app: create the ticket, resolve it,
 * read the survey, answer it, read the report. The only direct database access
 * is the setup/teardown and one deliberate manipulation (expiring a survey) that
 * the API has no reason to expose.
 */

import { vi, afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { TicketTestApp } from './support/ticket-app.js';
import { buildTicketApp, resetTicketDb } from './support/ticket-app.js';
import { describeWithDb, authHeader, TICKET_DB_URL } from './support/harness.js';

describeWithDb('CSAT capture and reporting', TICKET_DB_URL, () => {
  let ctx: TicketTestApp;

  beforeAll(async () => {
    ctx = await buildTicketApp();
    // This DB suite starts ticket-service alone. The assignment check normally
    // consults auth's active, support-capable directory under the caller JWT.
    vi.spyOn(globalThis,'fetch').mockImplementation(async (input,init)=>{
      const url = new URL(String(input));
      if (url.pathname !== '/api/v1/me/directory' || !new Headers(init?.headers).get('authorization')
        || url.searchParams.get('forTicket') !== 'true') throw new Error('Unexpected lookup');
      const id = url.searchParams.get('userId');
      return Response.json({data:{data:id === 'rep' ? [{id}] : []}});
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await ctx.close();
  });

  beforeEach(async () => {
    await resetTicketDb(ctx.prisma);
    ctx.producer.published.length = 0;

  });

  async function eventsOfType(eventType: string) {
    return ctx.prisma.outboxMessage.findMany({ where: { eventType }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  }

  async function createTicket(overrides: Record<string, unknown> = {}) {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tickets',
      headers: authHeader(ctx.app),
      payload: {
        subject: 'Printer will not connect to wifi',
        description: 'Office printer drops off the network every morning.',
        priority: 'HIGH',
        channel: 'EMAIL',
        requesterEmail: 'customer@example.com',
        assigneeId: 'rep',
        ...overrides,
      },
    });
    expect(response.statusCode).toBe(201);
    return response.json().data as { id: string; number: string; status: string };
  }

  async function resolve(ticketId: string) {
    const reply = await ctx.app.inject({
      method: 'POST', url: `/api/v1/tickets/${ticketId}/comments`, headers: authHeader(ctx.app),
      payload: { body: 'Your printer is now connected.', isInternal: false },
    });
    expect(reply.statusCode).toBe(201);
    const response = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/tickets/${ticketId}/transition`,
      headers: authHeader(ctx.app),
      payload: { status: 'RESOLVED', disposition: 'ANSWERED', resolution: 'Reconnected printer' },
    });
    expect(response.statusCode).toBe(200);
    return response.json().data;
  }

  it('creates a survey when the ticket is resolved, and reports the answer', async () => {
    const ticket = await createTicket();
    expect(ticket.status).toBe('NEW');

    await resolve(ticket.id);

    // 1. The survey exists and is addressed to the requester.
    const surveyResponse = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/csat/tickets/${ticket.id}`,
      headers: authHeader(ctx.app),
    });
    expect(surveyResponse.statusCode).toBe(200);
    const survey = surveyResponse.json().data;
    expect(survey).toBeTruthy();
    expect(survey.status).toBe('PENDING');
    expect(survey.sentAt).toBeNull();
    const beforeResponse = await ctx.app.inject({
      method: 'GET', url: '/api/v1/csat/summary', headers: authHeader(ctx.app),
    });
    expect(beforeResponse.json().data).toMatchObject({sent:0, pending:1, responded:0});
    expect(survey).not.toHaveProperty('token');
    expect(survey).not.toHaveProperty('requesterEmail');
    const customerToken = ((await eventsOfType('ticket.csat.requested'))[0].payload as {token:string}).token;
    expect(customerToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);

    // 2. The customer answers with no account at all: no Authorization header.
    const respond = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/csat/respond/${customerToken}`,
      payload: { score: 5, comment: 'Fixed it in ten minutes.' },
    });
    expect(respond.statusCode).toBe(200);
    expect(respond.json().data).toMatchObject({ recorded: true, score: 5 });

    // 3. The score is stored and visible on the ticket.
    const afterResponse = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/csat/tickets/${ticket.id}`,
      headers: authHeader(ctx.app),
    });
    expect(afterResponse.json().data).toMatchObject({ status: 'RESPONDED', score: 5 });

    // 4. The report reflects it.
    const summary = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/csat/summary',
      headers: authHeader(ctx.app),
    });
    expect(summary.statusCode).toBe(200);
    const report = summary.json().data;
    expect(report.byAssignee).toEqual([{assigneeId:'rep',responded:1,averageScore:5}]);
    await ctx.prisma.ticket.update({where:{id:ticket.id},data:{assigneeId:'later-agent'}});
    const again = await ctx.app.inject({method:'GET',url:'/api/v1/csat/summary',headers:authHeader(ctx.app)});
    expect(again.json().data.byAssignee).toEqual(report.byAssignee);
    expect(report.sent).toBe(1);
    expect(report.responded).toBe(1);
    expect(report.responseRate).toBe(100);
    expect(report.averageScore).toBe(5);
    expect(report.scoreDistribution['5']).toBe(1);
    expect(report.byChannel).toEqual([
      { channel: 'EMAIL', sent: 1, responded: 1, averageScore: 5 },
    ]);
  });

  it('records the csat_requested history row and emits the survey event', async () => {
    const ticket = await createTicket();
    await resolve(ticket.id);

    const history = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/tickets/${ticket.id}/history`,
      headers: authHeader(ctx.app),
    });
    const types = (history.json().data as Array<{ type: string }>).map((row) => row.type);
    expect(types).toContain('csat_requested');

    const events = (await eventsOfType('ticket.csat.requested'));
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      ticketId: ticket.id,
      requesterEmail: 'customer@example.com',
    });
  });

  it('refuses a second answer, an out-of-range score and an expired survey', async () => {
    const ticket = await createTicket();
    await resolve(ticket.id);
    const survey = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/csat/tickets/${ticket.id}`,
        headers: authHeader(ctx.app),
      })
    ).json().data;

    expect(survey).not.toHaveProperty('token');
    const customerToken = ((await eventsOfType('ticket.csat.requested'))[0].payload as {token:string}).token;
    // Out of range: rejected before anything is stored.
    const bad = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/csat/respond/${customerToken}`,
      payload: { score: 9 },
    });
    expect(bad.statusCode).toBe(422);

    const ok = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/csat/respond/${customerToken}`,
      payload: { score: 4 },
    });
    expect(ok.statusCode).toBe(200);

    // Double submit: the first answer stands.
    const again = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/csat/respond/${customerToken}`,
      payload: { score: 1 },
    });
    expect(again.statusCode).toBe(409);

    const stored = await ctx.prisma.csatSurvey.findFirst({ where: { ticketId: ticket.id } });
    expect(stored?.score).toBe(4);

    // Expiry is enforced server-side, not by hiding the page.
    const second = await createTicket({ subject: 'Second ticket', requesterEmail: 'other@example.com' });
    await resolve(second.id);
    const secondSurvey = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/csat/tickets/${second.id}`,
        headers: authHeader(ctx.app),
      })
    ).json().data;
    await ctx.prisma.csatSurvey.update({
      where: { id: secondSurvey.id },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const expired = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/csat/respond/${((await eventsOfType('ticket.csat.requested'))[1].payload as {token:string}).token}`,
      payload: { score: 3 },
    });
    expect(expired.statusCode).toBe(410);
  });

  it('keeps one outstanding survey per ticket across a reopen and re-resolve', async () => {
    const ticket = await createTicket();
    await resolve(ticket.id);
    await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/tickets/${ticket.id}/transition`,
      headers: authHeader(ctx.app),
      payload: { status: 'OPEN' },
    });
    await resolve(ticket.id);

    const surveys = await ctx.prisma.csatSurvey.findMany({ where: { ticketId: ticket.id } });
    expect(surveys.map(s => s.status).sort()).toEqual(['EXPIRED','PENDING']);
    const old = surveys.find(s => s.status === 'EXPIRED')!;
    const stale = await ctx.app.inject({method:'POST',url:'/api/v1/csat/respond/'+old.token,payload:{score:5}});
    expect(stale.statusCode).toBe(410);
  });

  it('counts expired unanswered links and replaces them only after a fresh resolution', async () => {
    const ticket = await createTicket();
    await resolve(ticket.id);
    await ctx.prisma.csatSurvey.updateMany({
      where: {ticketId:ticket.id}, data:{expiresAt:new Date(Date.now()-60000)},
    });
    const summary = await ctx.app.inject({
      method:'GET', url:'/api/v1/csat/summary', headers:authHeader(ctx.app),
    });
    expect(summary.json().data).toMatchObject({pending:0, expired:1, sent:0});
    const reopen = await ctx.app.inject({
      method:'POST', url:`/api/v1/tickets/${ticket.id}/transition`, headers:authHeader(ctx.app),
      payload:{status:'OPEN'},
    });
    expect(reopen.statusCode).toBe(200);
    await resolve(ticket.id);
    const surveys = await ctx.prisma.csatSurvey.findMany({where:{ticketId:ticket.id}});
    expect(surveys.map(s => s.status).sort()).toEqual(['EXPIRED','PENDING']);
    expect(new Set(surveys.map(s => s.token)).size).toBe(2);
  });

  it('rejects a stale resolution before writes, history and survey dispatch', async () => {
    const ticket = await createTicket();
    const result = await ctx.app.inject({
      method:'POST', url:`/api/v1/tickets/${ticket.id}/transition`, headers:authHeader(ctx.app),
      payload:{status:'RESOLVED', expectedUpdatedAt:new Date(0).toISOString(),
        disposition:'DUPLICATE',resolution:'Superseded ticket'},
    });
    expect(result.statusCode).toBe(409);
    expect((await eventsOfType('ticket.status_changed'))).toHaveLength(0);
    expect((await eventsOfType('ticket.csat.requested'))).toHaveLength(0);
    const unchanged = await ctx.app.inject({
      method:'GET', url:`/api/v1/tickets/${ticket.id}`, headers:authHeader(ctx.app),
    });
    expect(unchanged.json().data).toMatchObject({status:'NEW',resolvedAt:null});
  });

  it('blocks unanswered closure and audits exceptions without CSAT', async () => {
    const ticket = await createTicket();
    const finish = (disposition: string) => ctx.app.inject({
      method: 'POST', url: `/api/v1/tickets/${ticket.id}/transition`, headers: authHeader(ctx.app),
      payload: { status: 'CLOSED', disposition, resolution: 'Duplicate request' },
    });
    expect((await finish('ANSWERED')).statusCode).toBe(422);
    expect((await finish('DUPLICATE')).statusCode).toBe(200);
    expect((await eventsOfType('ticket.csat.requested'))).toHaveLength(0);
    expect(await ctx.prisma.csatSurvey.count({ where: { ticketId: ticket.id } })).toBe(0);
  });

  it('keeps a survey pending for answered tickets without an address', async () => {
    const ticket = await createTicket({ requesterEmail: undefined });
    await resolve(ticket.id);
    const survey = await ctx.prisma.csatSurvey.findFirst({ where: { ticketId: ticket.id } });
    expect(survey).toBeTruthy();
    // No requester email: the survey exists but is not marked delivered, so the
    // report does not count it as sent.
    expect(survey?.status).toBe('PENDING');
    expect(survey?.sentAt).toBeNull();

    const summary = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/csat/summary',
      headers: authHeader(ctx.app),
    });
    expect(summary.json().data.sent).toBe(0);
    expect(summary.json().data.pending).toBe(1);
  });

  it('requires a ticket permission to read the report', async () => {
    const noPerms = authHeader(ctx.app, { permissions: ['contacts:read'] });
    const report = await ctx.app.inject({ method: 'GET', url: '/api/v1/csat/summary', headers: noPerms });
    expect(report.statusCode).toBe(403);

    const anon = await ctx.app.inject({ method: 'GET', url: '/api/v1/csat/summary' });
    expect(anon.statusCode).toBe(401);
  });

  it('scopes surveys to the tenant that owns the ticket', async () => {
    const ticket = await createTicket();
    await resolve(ticket.id);

    const otherTenant = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/csat/tickets/${ticket.id}`,
      headers: authHeader(ctx.app, { tenantId: 'tenant-someone-else' }),
    });
    expect(otherTenant.statusCode).toBe(404);
  });
});
