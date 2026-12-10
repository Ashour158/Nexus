import { MailProvider, ProviderMessage, extractEmailAddress } from '../providers/mail.provider.js';
import { Db, parentMessageIds, resolveThread, upsertThread } from './threading.service.js';
import { EventPublisher, meetingActivityIdFromParents, publishEmailStored } from './comm-events.service.js';

export interface RecordResolver {
  /** Resolve an email address to CRM records. Returns null when unknown. */
  (tenantId: string, email: string): Promise<{ contactId: string | null; dealId: string | null; accountId: string | null } | null>;
}

export interface MailSyncDeps {
  prisma: Db;
  provider: MailProvider;
  log?: { warn: (...a: unknown[]) => void; info?: (...a: unknown[]) => void };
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
}

/**
 * Pull a mailbox through the provider interface and store every new message,
 * threading each one by its RFC 5322 headers before the provider's thread id is
 * trusted. Idempotent: a message already stored is skipped.
 */
export async function syncMailbox(
  deps: MailSyncDeps,
  conn: { tenantId: string; userId: string; provider: string; email: string; lastSyncAt?: Date | null }
): Promise<MailSyncResult> {
  const { prisma, provider, log, resolveRecord, producer } = deps;
  const ids = await provider.listMessageIds({ since: conn.lastSyncAt ?? null, max: 50 });
  const result: MailSyncResult = { fetched: ids.length, stored: 0, correlated: 0, threads: 0, failures: 0 };
  const touchedThreads = new Set<string>();

  // Fetch the new messages first, then store them oldest-first. A batch often
  // contains a reply before its parent (providers list newest first), and the
  // parent has to be in the table before the reply can be threaded onto it.
  const fresh: ProviderMessage[] = [];
  for (const id of ids) {
    try {
      const existing = await prisma.emailMessage.findUnique({ where: { messageId: id } });
      if (existing) continue;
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
      let links: { contactId: string | null; dealId: string | null; accountId: string | null } | null = null;
      if (resolveRecord && counterparty) {
        links = await resolveRecord(conn.tenantId, counterparty).catch(() => null);
      }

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
      await publishEmailStored(producer, log, {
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
  await prisma.emailConnection.update({ where: { userId: conn.userId }, data: { lastSyncAt: new Date() } });
  return result;
}
