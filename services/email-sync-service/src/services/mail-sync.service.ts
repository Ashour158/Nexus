import { MailProvider, ProviderMessage, extractEmailAddress } from '../providers/mail.provider.js';
import { Db, parentMessageIds, resolveThread, upsertThread } from './threading.service.js';
import { EventPublisher, meetingActivityIdFromParents, publishEmailStored } from './comm-events.service.js';

export interface RecordResolver {
  /** Resolve an email address to CRM records. Returns null when unknown. */
  (tenantId: string, email: string): Promise<{ contactId: string | null; leadId?: string | null; dealId: string | null; accountId: string | null } | null>;
}

export interface MailSyncDeps {
  prisma: Db;
  provider: MailProvider;
  log?: { warn: (...a: unknown[]) => void; info?: (...a: unknown[]) => void; error?: (...a: unknown[]) => void };
  /** Contact/deal resolution. Defaults to no linking, which keeps sync offline-safe. */
  resolveRecord?: RecordResolver;
  /** Kafka producer for email events on nexus.comms.emails. */
  producer?: EventPublisher | null;
}

export interface MailSyncResult {
  fetched: number;
  stored: number;
  correlated: number;
  threads: number;
  failures: number;
  /**
   * Messages that could not be linked to a contact because the CRM lookup
   * itself failed. Counted apart from `correlated` so a sync pointed at a dead
   * CRM cannot report a clean run: those messages are stored, and nothing on
   * the activity timeline will ever show them.
   */
  resolveFailures: number;
}

/**
 * Pull a mailbox through the provider interface and store every new message,
 * threading each one by its RFC 5322 headers before the provider's thread id is
 * trusted. Idempotent: a message already stored is skipped.
 */
export async function syncMailbox(
  deps: MailSyncDeps,
  conn: { id?: string; tenantId: string; userId: string; provider: string; email: string; createdAt?: Date; lastSyncAt?: Date | null }
): Promise<MailSyncResult> {
  const { prisma, provider, log, resolveRecord, producer } = deps;
  const generation = {
    tenantId: conn.tenantId, userId: conn.userId,
    ...(conn.id && provider.name !== 'stub' && { id: conn.id, createdAt: conn.createdAt, lastSyncAt: conn.lastSyncAt,
      provider: conn.provider, email: conn.email, syncEnabled: true }),
  };
  const current = async () => !conn.id || provider.name === 'stub' ||
    Boolean(await prisma.emailConnection.findFirst({ where: generation, select: { id: true } }));
  const started = new Date();
  const ids = await provider.listMessageIds({ since: conn.lastSyncAt ?? null, max: 50 });
  const result: MailSyncResult = { fetched: ids.length, stored: 0, correlated: 0, threads: 0, failures: 0, resolveFailures: 0 };
  const touchedThreads = new Set<string>();

  // Fetch the new messages first, then store them oldest-first. A batch often
  // contains a reply before its parent (providers list newest first), and the
  // parent has to be in the table before the reply can be threaded onto it.
  const fresh: ProviderMessage[] = [];
  for (const id of ids) {
    try {
      const existing = await prisma.emailMessage.findUnique({ where: { messageId: id } });
      if (existing) {
        if (provider.deltaCursor && existing.userId === conn.userId && existing.tenantId === conn.tenantId) {
          const { isRead } = await provider.getMessage(id);
          if (!await current()) throw new Error("Mailbox reconnected during sync");
          if (isRead !== existing.isRead) {
            await prisma.emailMessage.update({ where: { messageId: id }, data: { isRead } });
            await upsertThread(prisma, {
              tenantId: conn.tenantId, userId: conn.userId, provider: conn.provider, threadId: existing.threadId,
              subject: existing.subject, snippet: existing.snippet, lastMessageAt: existing.sentAt,
            });
          }
        }
        continue;
      }
      fresh.push(await provider.getMessage(id));
    } catch (err: any) {
      result.failures += 1;
      log?.warn({ err: err?.message, id }, 'mail-sync: fetch failed, skipping');
    }
  }
  fresh.sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime());

  for (const msg of fresh) {
    try {
      const resolution = await resolveThread(prisma, {
        tenantId: conn.tenantId,
        userId: conn.userId,
        provider: conn.provider,
        providerThreadId: msg.providerThreadId,
        rfcMessageId: msg.rfcMessageId,
        inReplyTo: msg.inReplyTo,
        references: msg.references,
      });
      if (resolution.correlatedBy !== 'provider') result.correlated += 1;

      const parents = parentMessageIds({ inReplyTo: msg.inReplyTo, references: msg.references });
      const counterparty = extractEmailAddress(msg.isInbound ? msg.from : msg.to);
      let links: { contactId: string | null; leadId?: string | null; dealId: string | null; accountId: string | null } | null = null;
      if (resolveRecord && counterparty) {
        // A failed lookup is not "no contact matched". It is logged with the URL
        // the sync was pointed at and counted, because the message is stored
        // either way and an unlinked message is invisible on the timeline.
        try {
          links = await resolveRecord(conn.tenantId, counterparty);
        } catch (err) {
          result.resolveFailures += 1;
          log?.error?.(
            {
              tenantId: conn.tenantId,
              counterparty,
              messageId: msg.externalId,
              resolveFailures: result.resolveFailures,
              error: err instanceof Error ? err.message : String(err),
            },
            'email-sync could not resolve the contact for a message; it is stored unlinked'
          );
        }
      }

      if (!await current()) throw new Error("Mailbox reconnected during sync");
      const created = await prisma.emailMessage.create({
        data: {
          tenantId: conn.tenantId,
          userId: conn.userId,
          provider: conn.provider,
          messageId: msg.externalId,
          threadId: resolution.threadId,
          subject: msg.subject,
          from: msg.from,
          to: msg.to,
          snippet: msg.snippet,
          body: msg.body,
          isRead: msg.isRead,
          isInbound: msg.isInbound,
          sentAt: msg.sentAt,
          rfcMessageId: msg.rfcMessageId,
          inReplyTo: msg.inReplyTo,
          contactId: links?.contactId ?? null,
          dealId: links?.dealId ?? null,
          accountId: links?.accountId ?? null,
        },
      });
      result.stored += 1;
      touchedThreads.add(resolution.threadId);

      await upsertThread(prisma, {
        tenantId: conn.tenantId,
        userId: conn.userId,
        provider: conn.provider,
        threadId: resolution.threadId,
        subject: msg.subject,
        snippet: msg.snippet,
        lastMessageAt: msg.sentAt,
        contactId: created.contactId,
        dealId: created.dealId,
        accountId: created.accountId,
      });

      // Events for the CRM timeline and cadence reply-exit. Same rules as the
      // pre-split publisher: linked messages only, fail-open.
      // Backfill restores history only. A moved or rediscovered message must
      // not repeat a CRM event or end a cadence that started after the reply.
      if (provider.name !== 'stub' && conn.createdAt && msg.sentAt < conn.createdAt) continue;
      const cadenceExecutionId = parents[0]?.match(/^comm-cadence-(c[a-z0-9]+)@[^@\s]+$/i)?.[1];
      await publishEmailStored(producer, log, {
        cadenceExecutionId, parentMessageId: parents[0], automatic: msg.automatic, leadId: links?.leadId,

        tenantId: conn.tenantId,
        messageId: created.id,
        threadId: resolution.threadId,
        isInbound: msg.isInbound,
        subject: msg.subject,
        from: msg.from,
        to: msg.to,
        contactId: created.contactId,
        dealId: created.dealId,
        accountId: created.accountId,
        meetingActivityId: meetingActivityIdFromParents(parents),
        correlated: resolution.correlatedBy !== 'provider',
        isReply: resolution.correlatedBy !== 'provider' || parents.length > 0,
        occurredAt: msg.sentAt,
      });
    } catch (err: any) {
      result.failures += 1;
      log?.warn({ err: err?.message, id: msg.externalId }, 'mail-sync: message failed, skipping');
    }
  }

  result.threads = touchedThreads.size;
  if (!result.failures) {
    await prisma.emailConnection.update({
      where: generation,
      data: { lastSyncAt: started, deltaCursor: provider.deltaCursor?.() },
    });
  }
  return result;
}
