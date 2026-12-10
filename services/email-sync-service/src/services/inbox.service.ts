import { Db } from './threading.service.js';

export const PRESENCE_TTL_MS = 120_000;

export interface ThreadListQuery {
  tenantId: string;
  /** Restrict to one mailbox owner. Omit for the whole shared inbox. */
  userId?: string | null;
  q?: string | null;
  dealId?: string | null;
  contactId?: string | null;
  assigneeId?: string | null;
  unassigned?: boolean;
  status?: string | null;
  take?: number;
}

export interface PresenceView {
  userId: string;
  mode: string;
  lastSeenAt: string;
  stale: boolean;
}

/**
 * Shared-inbox thread list. Every filter is an index-backed predicate:
 * (tenantId, assigneeId, status), (tenantId, lastMessageAt) or (tenantId, dealId).
 */
export async function listThreads(prisma: Db, query: ThreadListQuery) {
  const where: Record<string, unknown> = { tenantId: query.tenantId };
  if (query.userId) where.userId = query.userId;
  if (query.dealId) where.dealId = query.dealId;
  if (query.contactId) where.contactId = query.contactId;
  if (query.assigneeId) where.assigneeId = query.assigneeId;
  if (query.unassigned) where.assigneeId = null;
  if (query.status) where.status = query.status;
  if (query.q) {
    where.OR = [
      { subject: { contains: query.q, mode: 'insensitive' } },
      { snippet: { contains: query.q, mode: 'insensitive' } },
    ];
  }
  const threads = await prisma.emailThread.findMany({
    where,
    orderBy: { lastMessageAt: 'desc' },
    take: Math.min(query.take ?? 50, 100),
  });
  return threads;
}

/** One thread with its messages in sequence order and who is looking at it. */
export async function getThread(prisma: Db, opts: { tenantId: string; threadId: string }) {
  const thread = await prisma.emailThread.findFirst({ where: { tenantId: opts.tenantId, id: opts.threadId } });
  if (!thread) return null;
  const messages = await prisma.emailMessage.findMany({
    where: { tenantId: opts.tenantId, threadId: thread.providerThreadId },
    orderBy: { sentAt: 'asc' },
  });
  const presence = await getPresence(prisma, { tenantId: opts.tenantId, threadId: thread.id });
  return { thread, messages, presence };
}

export interface AssignInput {
  tenantId: string;
  threadId: string;
  assigneeId: string | null;
  actorId: string;
  /** Set when a rep takes a thread that is already owned by someone else. */
  force?: boolean;
}

export class ThreadConflictError extends Error {
  readonly code = 'THREAD_ALREADY_ASSIGNED';
  constructor(readonly assigneeId: string) {
    super(`Thread is already assigned to ${assigneeId}.`);
  }
}

/** Assign or release a thread. A release keeps the audit trail of who did it. */
export async function assignThread(prisma: Db, input: AssignInput) {
  const thread = await prisma.emailThread.findFirst({ where: { tenantId: input.tenantId, id: input.threadId } });
  if (!thread) return null;
  if (!input.force && thread.assigneeId && input.assigneeId && thread.assigneeId !== input.assigneeId) {
    throw new ThreadConflictError(thread.assigneeId);
  }
  return prisma.emailThread.update({
    where: { id: thread.id },
    data: {
      assigneeId: input.assigneeId,
      assignedAt: input.assigneeId ? new Date() : null,
      assignedBy: input.actorId,
    },
  });
}

/** Take ownership: succeeds when unassigned, 409 when someone else owns it. */
export async function claimThread(prisma: Db, input: { tenantId: string; threadId: string; userId: string; force?: boolean }) {
  return assignThread(prisma, { ...input, assigneeId: input.userId, actorId: input.userId });
}

export async function setThreadStatus(prisma: Db, input: { tenantId: string; threadId: string; status: string; actorId: string }) {
  const thread = await prisma.emailThread.findFirst({ where: { tenantId: input.tenantId, id: input.threadId } });
  if (!thread) return null;
  return prisma.emailThread.update({ where: { id: thread.id }, data: { status: input.status } });
}

export async function linkThreadToRecord(
  prisma: Db,
  input: { tenantId: string; threadId: string; contactId?: string | null; dealId?: string | null; accountId?: string | null }
) {
  const thread = await prisma.emailThread.findFirst({ where: { tenantId: input.tenantId, id: input.threadId } });
  if (!thread) return null;
  const data: Record<string, unknown> = {};
  if (input.contactId !== undefined) data.contactId = input.contactId;
  if (input.dealId !== undefined) data.dealId = input.dealId;
  if (input.accountId !== undefined) data.accountId = input.accountId;
  const updated = await prisma.emailThread.update({ where: { id: thread.id }, data });
  // Keep the messages of the thread pointing at the same record.
  await prisma.emailMessage.updateMany({
    where: { tenantId: input.tenantId, threadId: thread.providerThreadId },
    data,
  });
  return updated;
}

/** Heartbeat: record that a rep has the thread open (or is composing a reply). */
export async function touchPresence(prisma: Db, input: { tenantId: string; threadId: string; userId: string; mode?: string }) {
  const mode = input.mode ?? 'viewing';
  const existing = await prisma.threadPresence.findUnique({ where: { threadId_userId: { threadId: input.threadId, userId: input.userId } } });
  if (existing) {
    return prisma.threadPresence.update({ where: { id: existing.id }, data: { mode, lastSeenAt: new Date() } });
  }
  return prisma.threadPresence.create({
    data: { tenantId: input.tenantId, threadId: input.threadId, userId: input.userId, mode, lastSeenAt: new Date() },
  });
}

export async function getPresence(prisma: Db, opts: { tenantId: string; threadId: string }): Promise<PresenceView[]> {
  const rows = await prisma.threadPresence.findMany({
    where: { tenantId: opts.tenantId, threadId: opts.threadId },
    orderBy: { lastSeenAt: 'desc' },
  });
  const now = Date.now();
  return rows.map((r: any) => ({
    userId: r.userId,
    mode: r.mode,
    lastSeenAt: new Date(r.lastSeenAt).toISOString(),
    stale: now - new Date(r.lastSeenAt).getTime() > PRESENCE_TTL_MS,
  }));
}

/** Who is looking at what: the live presence rows across the shared inbox. */
export async function whoIsViewing(prisma: Db, opts: { tenantId: string; threadIds?: string[] }) {
  const where: Record<string, unknown> = { tenantId: opts.tenantId };
  if (opts.threadIds?.length) where.threadId = { in: opts.threadIds };
  const rows = await prisma.threadPresence.findMany({ where, orderBy: { lastSeenAt: 'desc' } });
  const now = Date.now();
  return rows
    .filter((r: any) => now - new Date(r.lastSeenAt).getTime() <= PRESENCE_TTL_MS)
    .map((r: any) => ({ threadId: r.threadId, userId: r.userId, mode: r.mode, lastSeenAt: new Date(r.lastSeenAt).toISOString() }));
}
