import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/ticket-client/index.js';
import { createTicketsService } from '../services/tickets.service.js';

const url = process.env.NEXUS_TEST_TICKET_DATABASE_URL ?? process.env.NEXUS_TEST_TICKET_CLOCK_DATABASE_URL;
if (url) {
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
    || !/^\/(?:qa_[a-z0-9_]+|nexus_suite_ticket_service|nexus_ticket|nexus_verify_ticket)$/.test(target.pathname)) {
    throw new Error('Expected a local ticket test database');
  }
}

it.skipIf(!url)('holds the customer clock, cancels warnings, reopens and escalates only once after a holiday', async () => {
  const raw = new PrismaClient({ datasources: { db: { url } } });
  const db = Object.assign(raw, { $read: raw });
  const tenantId = randomUUID();
  const service = createTicketsService(db, { publish: vi.fn().mockResolvedValue(undefined) } as never,
    { $queryRaw: async () => [{ tenant_id: tenantId }] } as never);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-12-18T21:30:00Z'));
    await db.entitlement.create({ data: { tenantId, accountId: 'a', name: 'expired',
      startAt: new Date('2026-01-01'), endAt: new Date('2026-12-18T21:29:00Z') } });
    await db.slaPolicy.create({ data: { tenantId, name: 'East', timeZone: 'America/New_York', isDefault: true,
      firstResponseMins: 60, resolutionMins: 540, businessHoursOnly: true, holidays: ['2026-12-21'] } });
    const ticket = await service.createTicket(tenantId, 'rep', { subject: 'Issue', accountId: 'a', assigneeId: 'rep' });
    expect(ticket.entitlementId).toBeNull();
    expect(await service.renewalRisk(tenantId, 'a')).toBe('REVIEW');
    expect(await service.renewalRisk(tenantId, 'other')).toBe('NO_OPEN_CASES');
    expect(await service.renewalRisk(randomUUID(), 'a')).toBe('NO_OPEN_CASES');
    expect(ticket.firstResponseDueAt?.toISOString()).toBe('2026-12-22T14:30:00.000Z');
    vi.setSystemTime(new Date('2026-12-18T21:45:00Z'));
    await service.transition(tenantId, ticket.id, 'rep', 'PENDING');
    const paused = await db.ticket.findFirstOrThrow({ where: { tenantId, id: ticket.id } });
    expect(paused.slaPausedAt?.toISOString()).toBe('2026-12-18T21:45:00.000Z');
    // The tenant suite also exercises schema-only databases without SQL triggers.
    if (process.env.NEXUS_TEST_TICKET_CLOCK_DATABASE_URL) {
      const outbox = await db.outboxMessage.findMany({ where: { tenantId, eventType: 'notification.requested' } });
      expect(outbox.map(row => row.payload)).toContainEqual(expect.objectContaining({ dueAt: null, userId: null }));
    }
    vi.setSystemTime(new Date('2026-12-22T15:00:00Z'));
    expect(await service.evaluateSlaBreaches()).toBe(0);
    const open = await service.transition(tenantId, ticket.id, 'rep', 'OPEN');
    expect(open?.firstResponseDueAt?.toISOString()).toBe('2026-12-22T15:45:00.000Z');
    expect(open?.resolutionDueAt?.toISOString()).toBe('2026-12-23T15:45:00.000Z');
    await service.transition(tenantId, ticket.id, 'rep', 'RESOLVED', 'DUPLICATE', 'Already handled');
    expect(await service.renewalRisk(tenantId, 'a')).toBe('NO_OPEN_CASES');
    expect((await service.transition(tenantId, ticket.id, 'rep', 'OPEN'))?.reopenCount).toBe(1);
    expect(await service.renewalRisk(tenantId, 'a')).toBe('ESCALATE');
    vi.setSystemTime(new Date('2026-12-22T15:46:00Z'));
    expect(await service.evaluateSlaBreaches()).toBe(1);
    const late = await service.createTicket(tenantId, 'rep', { subject: 'Late', assigneeId: 'rep' });
    await db.ticket.update({ where: { id: late.id }, data: {
      firstResponseDueAt: new Date('2020-01-01'), resolutionDueAt: new Date('2020-01-02'),
    } });
    await service.addComment(tenantId, late.id, 'rep', 'Investigating', false);
    expect(await service.transition(tenantId, late.id, 'rep', 'RESOLVED', 'ANSWERED', 'Answered directly'))
      .toMatchObject({ firstResponseBreached: true, resolutionBreached: true, slaBreached: true });
    await service.transition(tenantId, late.id, 'rep', 'OPEN');
    expect(await db.ticketEvent.count({ where: { tenantId, ticketId: late.id, type: 'sla_breached' } })).toBe(2);
    expect(await service.evaluateSlaBreaches()).toBe(0);
  } finally {
    vi.useRealTimers();
    await db.ticket.deleteMany({ where: { tenantId } });
    await db.ticketCounter.deleteMany({ where: { tenantId } });
    await db.slaPolicy.deleteMany({ where: { tenantId } });
    await db.entitlement.deleteMany({ where: { tenantId } });
    await db.outboxMessage.deleteMany({ where: { tenantId } });
    await db.$disconnect();
  }
}, 30000);
