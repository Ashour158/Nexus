import { normalizeMessageId } from '../providers/mail.provider.js';

/** Minimal prisma surface used here, so the in-memory test double fits. */
export type Db = Record<string, any>;

export interface ThreadingInput {
  tenantId: string;
  userId: string;
  provider: string;
  /** Provider thread id for this message. */
  providerThreadId: string;
  /** Message-ID of this message. */
  rfcMessageId: string | null;
  inReplyTo: string | null;
  references: string | null;
}

export interface ThreadResolution {
  /** Thread id every message of this conversation shares. */
  threadId: string;
  /** How we decided: 'in-reply-to' | 'references' | 'provider'. */
  correlatedBy: 'in-reply-to' | 'references' | 'provider';
  /** The stored message we followed, when we followed one. */
  parentMessageId: string | null;
}

/**
 * Parent Message-IDs, most authoritative first: In-Reply-To, then References
 * reversed (References lists oldest first, the immediate parent last).
 */
export function parentMessageIds(input: { inReplyTo?: string | null; references?: string | null }): string[] {
  const out: string[] = [];
  const inReplyTo = normalizeMessageId(input.inReplyTo);
  if (inReplyTo) out.push(inReplyTo);
  if (input.references) {
    const refs = input.references
      .split(/\s+/)
      .map((r) => normalizeMessageId(r))
      .filter((r): r is string => Boolean(r))
      .reverse();
    for (const r of refs) if (!out.includes(r)) out.push(r);
  }
  return out;
}

/**
 * Decide which thread a message belongs to.
 *
 * The provider's own thread id is only trusted as a fallback. A reply is placed
 * by its RFC 5322 headers first: if any ancestor Message-ID is already stored,
 * the message joins that ancestor's thread. That is what keeps a reply in the
 * right thread when a provider hands back a fresh thread id (Gmail does this for
 * replies to messages it did not originate, and every other provider differs).
 */
export async function resolveThread(prisma: Db, input: ThreadingInput): Promise<ThreadResolution> {
  const ids = parentMessageIds(input);
  for (const parentId of ids) {
    const parent = await prisma.emailMessage.findFirst({
      where: { tenantId: input.tenantId, rfcMessageId: parentId },
      orderBy: { sentAt: 'asc' },
    });
    if (parent?.threadId) {
      return {
        threadId: parent.threadId,
        correlatedBy: parentId === normalizeMessageId(input.inReplyTo) ? 'in-reply-to' : 'references',
        parentMessageId: parent.id ?? null,
      };
    }
  }

  // No ancestor stored yet: fall back to the provider's thread, but reuse an
  // existing thread id if the provider has already given us this one.
  const known = await prisma.emailMessage.findFirst({
    where: { tenantId: input.tenantId, threadId: input.providerThreadId },
    orderBy: { sentAt: 'asc' },
  });
  return {
    threadId: known?.threadId ?? input.providerThreadId,
    correlatedBy: 'provider',
    parentMessageId: null,
  };
}

/**
 * Create or refresh the shared-inbox row for a thread. Counters are recomputed
 * from the messages themselves so a re-sync cannot drift them.
 */
export async function upsertThread(
  prisma: Db,
  input: {
    tenantId: string;
    userId: string;
    provider: string;
    threadId: string;
    subject: string;
    snippet: string;
    lastMessageAt: Date;
    contactId?: string | null;
    dealId?: string | null;
    accountId?: string | null;
  }
) {
  const where = {
    tenantId_userId_provider_providerThreadId: {
      tenantId: input.tenantId,
      userId: input.userId,
      provider: input.provider,
      providerThreadId: input.threadId,
    },
  };
  const existing = await prisma.emailThread.findUnique({ where });

  const messages = await prisma.emailMessage.findMany({
    where: { tenantId: input.tenantId, threadId: input.threadId },
    orderBy: { sentAt: 'asc' },
  });
  const messageCount = messages.length;
  const unreadCount = messages.filter((m: any) => !m.isRead).length;
  const firstInbound = messages.find((m: any) => m.isInbound) ?? messages[0];
  const last = messages[messages.length - 1];
  const subject = firstInbound?.subject ?? input.subject;
  const snippet = last?.snippet ?? input.snippet;
  const lastMessageAt = last?.sentAt ?? input.lastMessageAt;
  const contactId = messages.find((m: any) => m.contactId)?.contactId ?? input.contactId ?? null;
  const dealId = messages.find((m: any) => m.dealId)?.dealId ?? input.dealId ?? null;
  const accountId = messages.find((m: any) => m.accountId)?.accountId ?? input.accountId ?? null;

  if (existing) {
    return prisma.emailThread.update({
      where: { id: existing.id },
      data: {
        subject,
        snippet,
        lastMessageAt,
        messageCount,
        unreadCount,
        isRead: unreadCount === 0,
        ...(contactId ? { contactId } : {}),
        ...(dealId ? { dealId } : {}),
        ...(accountId ? { accountId } : {}),
      },
    });
  }

  return prisma.emailThread.create({
    data: {
      tenantId: input.tenantId,
      userId: input.userId,
      provider: input.provider,
      providerThreadId: input.threadId,
      subject,
      snippet,
      lastMessageAt,
      messageCount,
      unreadCount,
      isRead: unreadCount === 0,
      assigneeId: null,
      assignedAt: null,
      assignedBy: null,
      status: 'OPEN',
      priority: 'NORMAL',
      contactId,
      dealId,
      accountId,
    },
  });
}
