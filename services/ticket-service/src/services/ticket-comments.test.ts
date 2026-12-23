import { describe, expect, it, vi } from 'vitest';
import { createTicketsService, TICKET_TOPIC } from './tickets.service.js';

function harness() {
  // Isolated sink. No provider clients, credentials, or live Kafka producer.
  const publish = vi.fn().mockResolvedValue(undefined);
  type Comment = { id: string; body: string; isInternal: boolean; createdAt: Date };
  const rows: Comment[] = [];
  const db = {
    slaPolicy: {findFirst: vi.fn()},
    ticket: { update: vi.fn(), findFirst: vi.fn().mockResolvedValue({ id: 't', firstRespondedAt: null }), updateMany: vi.fn() },
    ticketEvent: { create: vi.fn() },
    ticketComment: {
      create: vi.fn(({ data }: { data: Comment }) => {
        const row = { ...data, id: 'c' + rows.length, createdAt: new Date() };
        rows.push(row);
        return row;
      }),
      findMany: vi.fn(({ where }: { where: { isInternal?: boolean } }) =>
        rows.filter(row => where.isInternal === undefined || row.isInternal === where.isInternal)),
    },
    $transaction: (fn: (tx: unknown) => unknown) => fn(db),
  };
  const service = createTicketsService(db as never, { publish } as never);
  return { service, db, publish };
}

describe('ticket visibility and delivery receipts', () => {
  it('notifies the new owner exactly once with a deep link and records the handoff', async () => {
    const { service, db, publish } = harness();
    db.ticket.findFirst.mockResolvedValue({ id: 't', number: 'T-7', assigneeId: 'old' });
    db.ticket.update.mockResolvedValue({ id: 't', assigneeId: 'new' });
    await service.assign('tenant','t','manager',{assigneeId:'new'});
    db.ticket.findFirst.mockResolvedValue({ id: 't', number: 'T-7', assigneeId: 'new' });
    await service.assign('tenant','t','manager',{assigneeId:'new'});
    expect(publish.mock.calls.filter(([,e]) => e.type === 'notification.requested').map(([,e]) => e.payload))
      .toEqual([expect.objectContaining({recipientId:'new', actionUrl:'/tickets/t'})]);
    expect(db.ticketEvent.create.mock.calls[0][0].data.data).toMatchObject({previousAssigneeId:'old',assigneeId:'new'});
  });

  it('mentions alert teammates without sending the internal comment text', async () => {
    const { service, publish } = harness();
    await service.addComment('tenant','t','agent','private text',true,['agent','peer','peer']);
    expect(publish).toHaveBeenCalledOnce();
    expect(publish.mock.calls[0][1].payload).toMatchObject({recipientId:'peer', actionUrl:'/tickets/t'});
    expect(JSON.stringify(publish.mock.calls)).not.toContain('private text');
  });

  it('rejects an impossible SLA on create and partial update', async () => {
    const { service, db } = harness();
    const policy = {name:'bad', firstResponseMins:240, resolutionMins:60};
    await expect(service.createPolicy('tenant',policy)).rejects.toThrow(/Resolution/);
    db.slaPolicy.findFirst.mockResolvedValue({...policy,resolutionMins:300});
    await expect(service.updatePolicy('tenant','p',{resolutionMins:10})).rejects.toThrow(/Resolution/);
  });

  it('records private history without making an SLA response or notifying automation', async () => {
    const { db, service, publish } = harness();
    const note = await service.addComment('tenant', 't', 'agent', 'Private escalation context', true);
    expect(note).toMatchObject({ isInternal: true, deliveryStatus: null });
    expect(db.ticketEvent.create).toHaveBeenCalledTimes(1);
    expect(db.ticket.updateMany).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(await service.listComments('tenant', 't', false)).toEqual([]);
    expect(await service.listComments('tenant', 't', true)).toHaveLength(1);
  });

  it('marks a public reply saved and publishes only metadata to the ticket topic', async () => {
    const { db, service, publish } = harness();
    const reply = await service.addComment('tenant', 't', 'agent', 'We received your request', false);
    expect(reply).toMatchObject({ isInternal: false, deliveryStatus: 'saved' });
    expect(db.ticket.updateMany).toHaveBeenCalledWith({
      where: { id: 't', tenantId: 'tenant', firstRespondedAt: null }, data: { firstRespondedAt: reply?.createdAt },
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(TICKET_TOPIC, {
      tenantId: 'tenant', type: 'ticket.comment_added', payload: { ticketId: 't', commentId: 'c0', isInternal: false },
    });
    expect(await service.listComments('tenant', 't', false)).toEqual([reply]);
  });

  it('preserves the saved comment without claiming delivery when the sink is down', async () => {
    const { service, publish } = harness();
    publish.mockRejectedValueOnce(new Error('offline'));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await service.addComment('tenant', 't', 'agent', 'Reply', false)).toMatchObject({ deliveryStatus: 'saved' });
      expect(warning).toHaveBeenCalledOnce();
    } finally { warning.mockRestore(); }
  });
});
