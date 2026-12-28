import { describe, expect, it, vi } from 'vitest';
import { createTicketsService, TICKET_TOPIC } from './tickets.service.js';

function harness() {
  // Isolated sink. No provider clients, credentials, or live Kafka producer.
  const enqueue = vi.fn().mockResolvedValue(undefined);
  type Comment = { id: string; body: string; isInternal: boolean; createdAt: Date };
  const rows: Comment[] = [];
  const db = {
    outboxMessage: { create: ({ data }: { data: Record<string, unknown> }) =>
      enqueue(data.topic, { tenantId: data.tenantId, type: data.eventType, payload: data.payload }) },
    $executeRaw: vi.fn(),
    csatSurvey: { updateMany:vi.fn() },
    supportQueue: {findFirst:vi.fn()},
    slaPolicy: {findFirst: vi.fn()},
    ticket: { count:vi.fn(), update: vi.fn(), findFirst: vi.fn().mockResolvedValue({ id: 't', firstRespondedAt: null }), updateMany: vi.fn() },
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
  const service = createTicketsService(db as never, { publish: () => { throw new Error("Direct publish forbidden"); } } as never);
  return { service, db, enqueue };
}

describe('ticket visibility and delivery receipts', () => {
  it('rejects a stale assignment without writing a handoff event or notifying',async()=>{
    const {service,db,enqueue} = harness();
    const revision = '2026-12-20T00:00:00.000Z';
    db.ticket.findFirst.mockResolvedValue({id:'t',assigneeId:'new',updatedAt:new Date()});
    db.ticket.update.mockRejectedValue({code:'P2025'});
    await expect(service.assign('tenant','t','manager',{expectedUpdatedAt:revision,assigneeId:'other'}))
      .rejects.toMatchObject({code:'CONFLICT'});
    expect(db.ticket.update.mock.calls[0][0].where).toMatchObject({id:'t',tenantId:'tenant',updatedAt:new Date(revision)});
    expect(db.ticketEvent.create).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('reopens a full queue ticket visibly unassigned under the routing lock',async()=>{
    const {service,db} = harness();
    db.ticket.findFirst.mockResolvedValue({id:'t',status:'RESOLVED',queueId:'q',assigneeId:'rep'});
    db.supportQueue.findFirst.mockResolvedValue({id:'q',capacity:1});
    db.ticket.count.mockResolvedValue(1);
    db.ticket.update.mockResolvedValue({id:'t',status:'OPEN',queueId:null,assigneeId:null});
    await service.transition('tenant','t','manager','OPEN');
    expect(db.$executeRaw).toHaveBeenCalledOnce();
    expect(db.ticket.update.mock.calls[0][0].data).toMatchObject({queueId:null,assigneeId:null,status:'OPEN'});
    expect(db.csatSurvey.updateMany).toHaveBeenCalledWith({
      where:{tenantId:'tenant',ticketId:'t',status:{in:['PENDING','SENT']}},
      data:{status:'EXPIRED',expiresAt:expect.any(Date)},
    });
    expect(db.ticketEvent.create.mock.calls[0][0].data).toMatchObject({type:'routing_overflow'});
  });

  it('notifies the assignee once even if also mentioned in a note',async()=>{
    const {service,db,enqueue} = harness();
    db.ticket.findFirst.mockResolvedValue({id:'t',number:'T-7',assigneeId:'rep'});
    await service.addComment('tenant','t','agent','Note',true,['rep']);
    await service.addComment('tenant','t','agent','Follow up',true);
    expect(enqueue.mock.calls.map(([,event])=>event.payload.recipientId)).toEqual(['rep','rep']);
  });

  it('notifies the new owner exactly once with a deep link and records the handoff', async () => {
    const { service, db, enqueue } = harness();
    db.ticket.findFirst.mockResolvedValue({ id: 't', number: 'T-7', assigneeId: 'old' });
    db.ticket.update.mockResolvedValue({ id: 't', assigneeId: 'new' });
    await service.assign('tenant','t','manager',{assigneeId:'new'});
    db.ticket.findFirst.mockResolvedValue({ id: 't', number: 'T-7', assigneeId: 'new' });
    await service.assign('tenant','t','manager',{assigneeId:'new'});
    expect(enqueue.mock.calls.filter(([,e]) => e.type === 'notification.requested').map(([,e]) => e.payload))
      .toEqual([expect.objectContaining({recipientId:'new', actionUrl:'/tickets/t'})]);
    expect(db.ticketEvent.create.mock.calls[0][0].data.data).toMatchObject({previousAssigneeId:'old',assigneeId:'new'});
  });

  it('mentions alert teammates without sending the internal comment text', async () => {
    const { service, enqueue } = harness();
    await service.addComment('tenant','t','agent','private text',true,['agent','peer','peer']);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue.mock.calls[0][1].payload).toMatchObject({recipientId:'peer', actionUrl:'/tickets/t'});
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain('private text');
  });

  it('rejects an impossible SLA on create and partial update', async () => {
    const { service, db } = harness();
    const policy = {name:'bad', firstResponseMins:240, resolutionMins:60};
    await expect(service.createPolicy('tenant',policy)).rejects.toThrow(/Resolution/);
    db.slaPolicy.findFirst.mockResolvedValue({...policy,resolutionMins:300});
    await expect(service.updatePolicy('tenant','p',{resolutionMins:10})).rejects.toThrow(/Resolution/);
  });

  it('records private history without making an SLA response or notifying automation', async () => {
    const { db, service, enqueue } = harness();
    const note = await service.addComment('tenant', 't', 'agent', 'Private escalation context', true);
    expect(note).toMatchObject({ isInternal: true, deliveryStatus: null });
    expect(db.ticketEvent.create).toHaveBeenCalledTimes(1);
    expect(db.ticket.updateMany).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(await service.listComments('tenant', 't', false)).toEqual([]);
    expect(await service.listComments('tenant', 't', true)).toHaveLength(1);
  });

  it('marks a public reply saved and enqueues only metadata to the ticket topic', async () => {
    const { db, service, enqueue } = harness();
    const reply = await service.addComment('tenant', 't', 'agent', 'We received your request', false);
    expect(reply).toMatchObject({ isInternal: false, deliveryStatus: 'saved' });
    expect(db.ticket.updateMany).toHaveBeenCalledWith({
      where: { id: 't', tenantId: 'tenant', firstRespondedAt: null }, data: { firstRespondedAt: reply?.createdAt },
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(TICKET_TOPIC, {
      tenantId: 'tenant', type: 'ticket.comment_added', payload: { ticketId: 't', commentId: 'c0', isInternal: false },
    });
    expect(await service.listComments('tenant', 't', false)).toEqual([reply]);
  });

  it('fails the transaction when the outbox cannot record a reply', async () => {
    const { service, enqueue } = harness();
    enqueue.mockRejectedValueOnce(new Error('offline'));
    await expect(service.addComment('tenant', 't', 'agent', 'Reply', false)).rejects.toThrow('offline');
  });
});
