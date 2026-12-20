import type { FastifyInstance } from 'fastify';
import { ServiceDeps, fail, selfOnly, tenantOf, userOf } from './types.js';
import {
  ThreadConflictError,
  assignThread,
  claimThread,
  getThread,
  linkThreadToRecord,
  listThreads,
  setThreadStatus,
  touchPresence,
  whoIsViewing,
} from '../services/inbox.service.js';

/** Shared-inbox routes: list, read, assign, claim, link to a record, presence. */
export function registerInboxRoutes(app: FastifyInstance, deps: ServiceDeps) {
  const { prisma } = deps;

  // Legacy per-mailbox inbox the web app calls today. Kept byte-compatible.
  app.get('/inbox/:userId', async (req, reply) => {
    const tenantId = tenantOf(req);
    const userId = selfOnly(req, reply, (req.params as { userId: string }).userId);
    if (!userId) return reply;
    const q = (req.query as { q?: string; dealId?: string }).q ?? '';
    const dealId = (req.query as { dealId?: string }).dealId;

    const conn = await prisma.emailConnection.findFirst({ where: { tenantId, userId } });
    if (!conn) return fail(reply, 404, 'NOT_CONNECTED', 'No email connection found. Connect Gmail first.');

    const threads = await listThreads(prisma, { tenantId, userId, q, dealId });

    // The list view shows the sender of the newest message in each thread.
    const threadIds = threads.map((t: any) => t.providerThreadId);
    const messages = threadIds.length
      ? await prisma.emailMessage.findMany({ where: { tenantId, userId, threadId: { in: threadIds } }, orderBy: { sentAt: 'asc' } })
      : [];
    const senderByThread = new Map<string, string>();
    const unreadFrom = new Map<string, string>();
    for (const m of messages) {
      senderByThread.set(m.threadId, m.from);
      if (m.isInbound && !m.isRead) unreadFrom.set(m.threadId, m.from);
    }

    return threads.map((t: any) => ({
      id: t.providerThreadId,
      threadId: t.id,
      subject: t.subject,
      unreadFrom: unreadFrom.get(t.providerThreadId) ?? null,
      from: senderByThread.get(t.providerThreadId) ?? null,
      snippet: t.snippet,
      sentAt: new Date(t.lastMessageAt).toISOString(),
      isRead: t.isRead,
      messageCount: t.messageCount,
      unreadCount: t.unreadCount,
      assigneeId: t.assigneeId,
      status: t.status,
      dealId: t.dealId,
      contactId: t.contactId,
      userId: t.userId,
    }));
  });

  // Shared inbox across every mailbox in the tenant.
  app.get('/threads', async (req) => {
    const tenantId = tenantOf(req);
    const q = req.query as {
      q?: string;
      dealId?: string;
      contactId?: string;
      assigneeId?: string;
      status?: string;
      unassigned?: string;
      take?: string;
    };
    const threads = await listThreads(prisma, {
      tenantId,
      q: q.q ?? null,
      dealId: q.dealId ?? null,
      contactId: q.contactId ?? null,
      assigneeId: q.assigneeId ?? null,
      status: q.status ?? null,
      unassigned: q.unassigned === 'true' || q.unassigned === '1',
      take: q.take ? parseInt(q.take, 10) : undefined,
    });
    return threads.map((t: any) => ({
      id: t.id,
      providerThreadId: t.providerThreadId,
      subject: t.subject,
      snippet: t.snippet,
      lastMessageAt: new Date(t.lastMessageAt).toISOString(),
      messageCount: t.messageCount,
      unreadCount: t.unreadCount,
      isRead: t.isRead,
      assigneeId: t.assigneeId,
      assignedAt: t.assignedAt ? new Date(t.assignedAt).toISOString() : null,
      assignedBy: t.assignedBy,
      status: t.status,
      priority: t.priority,
      contactId: t.contactId,
      dealId: t.dealId,
      accountId: t.accountId,
      userId: t.userId,
    }));
  });

  // Thread detail: messages in sequence order + who has it open.
  app.get('/threads/:threadId', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { threadId } = req.params as { threadId: string };
    const found = await getThread(prisma, { tenantId, threadId });
    if (!found) return fail(reply, 404, 'THREAD_NOT_FOUND', 'Thread not found.');
    return {
      thread: found.thread,
      presence: found.presence,
      messages: found.messages.map((m: any) => ({
        id: m.id,
        messageId: m.messageId,
        rfcMessageId: m.rfcMessageId,
        inReplyTo: m.inReplyTo,
        from: m.from,
        to: m.to,
        subject: m.subject,
        body: m.body,
        snippet: m.snippet,
        sentAt: new Date(m.sentAt).toISOString(),
        isInbound: m.isInbound,
        isRead: m.isRead,
        contactId: m.contactId,
        dealId: m.dealId,
      })),
    };
  });

  // Legacy thread read used by the inbox screen.
  app.get('/threads/:userId/:threadId', async (req, reply) => {
    const { threadId } = req.params as { userId: string; threadId: string };
    const tenantId = tenantOf(req);
    const userId = selfOnly(req, reply, (req.params as { userId: string }).userId);
    if (!userId) return reply;
    const conn = await prisma.emailConnection.findFirst({ where: { tenantId, userId } });
    if (!conn) return fail(reply, 404, 'NOT_CONNECTED', 'No email connection found.');
    const messages = await prisma.emailMessage.findMany({
      where: { tenantId, userId, threadId },
      orderBy: { sentAt: 'asc' },
    });
    return messages.map((m: any) => ({
      id: m.id,
      from: m.from,
      to: m.to,
      body: m.body,
      sentAt: new Date(m.sentAt).toISOString(),
      isInbound: m.isInbound,
    }));
  });

  app.post('/threads/:threadId/assign', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { threadId } = req.params as { threadId: string };
    const body = req.body as { assigneeId?: string | null; force?: boolean };
    try {
      const updated = await assignThread(prisma, {
        tenantId,
        threadId,
        assigneeId: body?.assigneeId ?? null,
        actorId: userOf(req) ?? 'unknown',
        force: Boolean(body?.force),
      });
      if (!updated) return fail(reply, 404, 'THREAD_NOT_FOUND', 'Thread not found.');
      return updated;
    } catch (err: any) {
      if (err instanceof ThreadConflictError) {
        return reply.code(409).send({ success: false, error: { code: err.code, message: err.message, assigneeId: err.assigneeId } });
      }
      throw err;
    }
  });

  app.post('/threads/:threadId/claim', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { threadId } = req.params as { threadId: string };
    const userId = userOf(req);
    if (!userId) return fail(reply, 401, 'NO_USER', 'A user id is required to claim a thread.');
    const body = (req.body ?? {}) as { force?: boolean };
    try {
      const updated = await claimThread(prisma, { tenantId, threadId, userId, force: Boolean(body.force) });
      if (!updated) return fail(reply, 404, 'THREAD_NOT_FOUND', 'Thread not found.');
      return updated;
    } catch (err: any) {
      if (err instanceof ThreadConflictError) {
        return reply.code(409).send({ success: false, error: { code: err.code, message: err.message, assigneeId: err.assigneeId } });
      }
      throw err;
    }
  });

  app.patch('/threads/:threadId', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { threadId } = req.params as { threadId: string };
    const body = (req.body ?? {}) as { status?: string; contactId?: string | null; dealId?: string | null; accountId?: string | null };
    let updated: any = null;
    if (body.status) updated = await setThreadStatus(prisma, { tenantId, threadId, status: body.status, actorId: userOf(req) ?? 'unknown' });
    if (body.contactId !== undefined || body.dealId !== undefined || body.accountId !== undefined) {
      updated = await linkThreadToRecord(prisma, {
        tenantId,
        threadId,
        contactId: body.contactId,
        dealId: body.dealId,
        accountId: body.accountId,
      });
    }
    if (!updated) return fail(reply, 404, 'THREAD_NOT_FOUND', 'Thread not found.');
    return updated;
  });

  app.post('/threads/:threadId/presence', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { threadId } = req.params as { threadId: string };
    const userId = userOf(req);
    if (!userId) return fail(reply, 401, 'NO_USER', 'A user id is required.');
    const body = (req.body ?? {}) as { mode?: string };
    const row = await touchPresence(prisma, { tenantId, threadId, userId, mode: body.mode });
    return { success: true, data: row };
  });

  app.get('/presence', async (req) => {
    const tenantId = tenantOf(req);
    const q = req.query as { threadIds?: string };
    const threadIds = q.threadIds ? q.threadIds.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    return whoIsViewing(prisma, { tenantId, threadIds });
  });
}
