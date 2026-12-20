import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CadencePrisma } from '../prisma.js';

// Store the normalized destination digest with the execution. This links a
// reply from a lead even when mailbox enrichment resolves only contacts.
export function queuedEmailResult(to: string) {
  return 'queued:' + createHash('sha256').update(to.trim().toLowerCase()).digest('hex');
}

const identity = z.object({
  contactId: z.string().min(1).nullish(),
  leadId: z.string().min(1).nullish(),
  occurredAt: z.string().datetime(),
});
const booking = identity.extend({
  type: z.literal('MEETING'), status: z.literal('PLANNED'), activityId: z.string().min(1),
  startDate: z.string().datetime().nullish(), dueDate: z.string().datetime().nullish(),
});

export const replySignal = identity.extend({
  cadenceExecutionId: z.string().cuid().optional(),
  parentMessageId: z.string().min(1).max(1000).optional(),
  direction: z.literal('INBOUND'), sender: z.string().email(),
  isReply: z.literal(true), automatic: z.literal(false),
});

function mailboxResult(to: string, messageId: string) {
  return 'mailbox:' + createHash('sha256').update(JSON.stringify([to.trim().toLowerCase(), messageId])).digest('hex');
}

// Provider Message-IDs are opaque. Only the rep who owns the step may
// associate an outbound mailbox message with it.
export async function bindMailboxMessage(prisma: CadencePrisma, tenantId: string, payload: unknown) {
  const parsed = identity.extend({
    cadenceExecutionId: z.string().cuid(), ownerId: z.string().min(1), direction: z.literal('OUTBOUND'),
    rfcMessageId: z.string().min(1).max(1000), to: z.string().email(),
  }).safeParse(payload);
  if (!parsed.success) return;
  const { contactId, leadId, ownerId, cadenceExecutionId, rfcMessageId, to, occurredAt } = parsed.data;
  if (!contactId && !leadId) return;
  await prisma.stepExecution.updateMany({
    where: {
      id: cadenceExecutionId, stepType: 'EMAIL', status: { in: ['AWAITING_REP', 'EXECUTED'] },
      OR: [{ result: null }, { result: 'Sent' }],
      enrollment: { tenantId, ownerId, objectType: contactId ? 'CONTACT' : 'LEAD', objectId: contactId || leadId!,
        enrolledAt: { lte: new Date(occurredAt) } },
    },
    data: { result: mailboxResult(to, rfcMessageId) },
  });
}

// Booking means creation of a scheduled meeting. Neither completion nor
// cancellation is a booking. Cancellation never restarts prior outreach.
export async function exitOnBooking(prisma: CadencePrisma, tenantId: string, payload: unknown) {
  const parsed = booking.safeParse(payload);
  if (!parsed.success) return 0;
  const { contactId, leadId, occurredAt, startDate, dueDate } = parsed.data;
  if (!(startDate || dueDate) || !(contactId || leadId)) return 0;
  const result = await prisma.cadenceEnrollment.updateMany({
    where: {
      tenantId, status: 'ACTIVE', enrolledAt: { lte: new Date(occurredAt) },
      cadence: { tenantId, exitOnMeeting: true },
      OR: [
        ...(contactId ? [{ objectType: 'CONTACT' as const, objectId: contactId }] : []),
        ...(leadId ? [{ objectType: 'LEAD' as const, objectId: leadId }] : []),
      ],
    },
    data: { status: 'EXITED', exitReason: 'meeting_booked', exitedAt: new Date() },
  });
  return result.count;
}

export async function exitOnReply(prisma: CadencePrisma, tenantId: string, payload: unknown) {
  const parsed = replySignal.safeParse(payload);
  if (!parsed.success) return 0;
  const { cadenceExecutionId, sender, contactId, leadId, occurredAt, parentMessageId } = parsed.data;
  if (!cadenceExecutionId && !parentMessageId) return 0;
  const execution = await prisma.stepExecution.findFirst({
    where: {
      id: cadenceExecutionId, stepType: 'EMAIL', status: { in: ['AWAITING_REP', 'EXECUTED'] },
      result: cadenceExecutionId ? queuedEmailResult(sender) : mailboxResult(sender, parentMessageId!),
      enrollment: { tenantId },
    },
    select: { enrollmentId: true, createdAt: true, enrollment: { select: { objectId: true, objectType: true } } },
  });
  if (!execution) return 0;
  const { objectId, objectType } = execution.enrollment;
  const resolved = objectType === 'CONTACT' ? contactId : leadId;
  if ((contactId || leadId) && resolved !== objectId) return 0;
  const result = await prisma.cadenceEnrollment.updateMany({
    where: {
      tenantId, id: execution.enrollmentId, objectId, objectType, status: 'ACTIVE',
      enrolledAt: { lte: new Date(Math.min(Date.parse(occurredAt), execution.createdAt.getTime())) },
      cadence: { tenantId, exitOnReply: true },
    },
    data: { status: 'EXITED', exitReason: 'replied', exitedAt: new Date() },
  });
  return result.count;
}
