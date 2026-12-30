/**
 * Omnichannel routing: prove a ticket created over a channel lands in the queue
 * the rules choose, with the owner the queue's strategy picks, and that the
 * decision is visible afterwards (ticket row, queue view, ticket history).
 */

import { vi, afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { TicketTestApp } from './support/ticket-app.js';
import { buildTicketApp, resetTicketDb } from './support/ticket-app.js';
import { describeWithDb, authHeader, TICKET_DB_URL } from './support/harness.js';

describeWithDb('omnichannel routing', TICKET_DB_URL, () => {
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
      return Response.json({data:{data:id === 'agent-9' ? [{id}] : []}});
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

  async function createQueue(body: Record<string, unknown>) {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/queues',
      headers: authHeader(ctx.app),
      payload: body,
    });
    expect(response.statusCode).toBe(201);
    return response.json().data as { id: string; name: string; strategy: string };
  }

  async function createRule(body: Record<string, unknown>) {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/routing-rules',
      headers: authHeader(ctx.app),
      payload: body,
    });
    expect(response.statusCode).toBe(201);
    return response.json().data as { id: string };
  }

  async function createTicket(body: Record<string, unknown>) {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tickets',
      headers: authHeader(ctx.app),
      payload: { subject: 'Help with my invoice', ...body },
    });
    expect(response.statusCode).toBe(201);
    return response.json().data as {
      id: string;
      queueId: string | null;
      assigneeId: string | null;
      channel: string;
    };
  }

  it('skips retired destinations and records only the rule that could actually route the ticket', async () => {
    const retired = await createQueue({ name: 'Retired', memberIds:['former'] });
    const live = await createQueue({ name: 'New queue', strategy:'ROUND_ROBIN', memberIds:['agent-1'] });
    await createRule({ name:'Old routing', position:1, channel:'PHONE', queueId:retired.id });
    await createRule({ name:'Live routing', position:2, channel:'PHONE', queueId:live.id });
    await ctx.prisma.supportQueue.update({where:{id:retired.id},data:{active:false}});
    expect(await createTicket({channel:'PHONE'})).toMatchObject({queueId:live.id,assigneeId:'agent-1'});
  });

  it('serializes concurrent requests for the last slot and uses overflow', async () => {
    const first = await createQueue({ name: 'Primary', channel: 'EMAIL', capacity: 1, memberIds: ['first'] });
    const second = await createQueue({ name: 'Overflow', channel: 'EMAIL', capacity: 1, memberIds: ['second'] });
    await createRule({ name: 'Primary first', channel: 'EMAIL', queueId: first.id });
    const results = await Promise.all([createTicket({channel:'EMAIL'}), createTicket({channel:'EMAIL'})]);
    expect(results.map(row => row.queueId).sort()).toEqual([first.id, second.id].sort());
    expect((await createTicket({channel:'EMAIL'})).queueId).toBeNull();
  });

  it('routes a channel to a queue and round-robins the owner', async () => {
    const emailQueue = await createQueue({
      name: 'Email support',
      channel: 'EMAIL',
      strategy: 'ROUND_ROBIN',
      memberIds: ['agent-1', 'agent-2'],
    });
    await createRule({ name: 'Email to email queue', channel: 'EMAIL', queueId: emailQueue.id });

    const first = await createTicket({ channel: 'EMAIL', subject: 'Invoice question' });
    expect(first.queueId).toBe(emailQueue.id);
    expect(first.assigneeId).toBe('agent-1');

    // The rotation cursor advanced, so the next email goes to the other agent.
    const second = await createTicket({ channel: 'EMAIL', subject: 'Second invoice question' });
    expect(second.queueId).toBe(emailQueue.id);
    expect(second.assigneeId).toBe('agent-2');

    const third = await createTicket({ channel: 'EMAIL', subject: 'Third invoice question' });
    expect(third.assigneeId).toBe('agent-1');
  });

  it('honours rule order, tags and subject matching', async () => {
    const urgent = await createQueue({ name: 'Escalations', strategy: 'MANUAL' });
    const general = await createQueue({ name: 'General', strategy: 'MANUAL' });

    // Higher position number = evaluated later; the specific rule must be first.
    await createRule({
      name: 'Urgent email',
      position: 0,
      channel: 'EMAIL',
      priority: 'URGENT',
      queueId: urgent.id,
    });
    await createRule({
      name: 'Billing subject',
      position: 1,
      subjectContains: 'refund',
      queueId: general.id,
    });

    const urgentTicket = await createTicket({ channel: 'EMAIL', priority: 'URGENT', subject: 'Everything is down' });
    expect(urgentTicket.queueId).toBe(urgent.id);
    // MANUAL queue: routed, but nobody is auto-assigned.
    expect(urgentTicket.assigneeId).toBeNull();

    const refundTicket = await createTicket({ channel: 'WEB', subject: 'I want a REFUND please' });
    expect(refundTicket.queueId).toBe(general.id);

    const plain = await createTicket({ channel: 'WEB', subject: 'How do I export a report?' });
    // No rule matched and there is no default queue: unrouted, not mis-routed.
    expect(plain.queueId).toBeNull();
  });

  it('falls back to the channel queue, then the default queue', async () => {
    const chatQueue = await createQueue({ name: 'Chat', channel: 'CHAT', strategy: 'MANUAL' });
    const defaultQueue = await createQueue({ name: 'Catch all', strategy: 'MANUAL', isDefault: true });

    const chat = await createTicket({ channel: 'CHAT', subject: 'Live chat question' });
    expect(chat.queueId).toBe(chatQueue.id);

    const phone = await createTicket({ channel: 'PHONE', subject: 'Phone call summary' });
    expect(phone.queueId).toBe(defaultQueue.id);
  });

  it('assigns to the least busy member when the queue says so', async () => {
    const queue = await createQueue({
      name: 'Balanced',
      strategy: 'LEAST_BUSY',
      memberIds: ['busy-agent', 'free-agent'],
    });
    await createRule({ name: 'Web to balanced', channel: 'WEB', queueId: queue.id });

    // Seed one open ticket owned by busy-agent in this queue.
    const seeded = await createTicket({ channel: 'WEB', subject: 'Seeded ticket' });
    expect(seeded.queueId).toBe(queue.id);
    await ctx.prisma.ticket.update({
      where: { id: seeded.id },
      data: { assigneeId: 'busy-agent' },
    });

    const next = await createTicket({ channel: 'WEB', subject: 'Next ticket' });
    expect(next.queueId).toBe(queue.id);
    expect(next.assigneeId).toBe('free-agent');
  });

  it('shows the queue work list with its load, and moves a ticket by hand', async () => {
    const queue = await createQueue({
      name: 'Tier one',
      channel: 'EMAIL',
      strategy: 'MANUAL',
      capacity: 5,
    });
    const other = await createQueue({ name: 'Tier two', strategy: 'MANUAL' });
    await createRule({ name: 'Email tier one', channel: 'EMAIL', queueId: queue.id });

    const ticket = await createTicket({ channel: 'EMAIL', subject: 'Cannot log in' });

    const view = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/queues/${queue.id}/tickets`,
      headers: authHeader(ctx.app),
    });
    expect(view.statusCode).toBe(200);
    const body = view.json();
    expect(body.queue.openTickets).toBe(1);
    expect(body.queue.capacityRemaining).toBe(4);
    expect(body.queue.atCapacity).toBe(false);
    expect(body.data.map((row: { id: string }) => row.id)).toEqual([ticket.id]);

    // Move it to the other queue, and pin an owner explicitly.
    const moved = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/tickets/${ticket.id}/route`,
      headers: authHeader(ctx.app),
      payload: { queueId: other.id, assigneeId: 'agent-9' },
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().data).toMatchObject({ queueId: other.id, assigneeId: 'agent-9' });

    const history = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/tickets/${ticket.id}/history`,
      headers: authHeader(ctx.app),
    });
    const routed = (history.json().data as Array<{ type: string; data: Record<string, unknown> }>).filter(
      (row) => row.type === 'routed'
    );
    // One row from creation (rule match) and one from the manual move.
    expect(routed).toHaveLength(2);
    expect(routed[0]?.data).toMatchObject({ queueId: queue.id, reason: 'rule' });
    expect(routed[1]?.data).toMatchObject({ queueId: other.id, manual: true });
  });

  it('refuses routing writes without the admin permission', async () => {
    const agentOnly = authHeader(ctx.app, {
      permissions: ['tickets:read', 'tickets:create', 'tickets:update', 'tickets:assign'],
    });
    const denied = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/queues',
      headers: agentOnly,
      payload: { name: 'Should not exist' },
    });
    expect(denied.statusCode).toBe(403);

    const sla = await ctx.app.inject({
      method: 'POST', url: '/api/v1/sla-policies', headers: agentOnly,
      payload: { name: 'Unauthorized', firstResponseMins: 60, resolutionMins: 120 },
    });
    expect(sla.statusCode).toBe(403);

    // Reading the queue list only needs ticket read.
    const allowed = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/queues',
      headers: agentOnly,
    });
    expect(allowed.statusCode).toBe(200);
  });

  it('keeps one default queue per tenant', async () => {
    const first = await createQueue({ name: 'Default one', isDefault: true });
    const second = await createQueue({ name: 'Default two', isDefault: true });

    const defaults = await ctx.prisma.supportQueue.findMany({ where: { isDefault: true } });
    expect(defaults).toHaveLength(1);
    expect(defaults[0]?.id).toBe(second.id);

    const refreshedFirst = await ctx.prisma.supportQueue.findUnique({ where: { id: first.id } });
    expect(refreshedFirst?.isDefault).toBe(false);
  });
});
