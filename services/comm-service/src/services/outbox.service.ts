import { campaignReceipt, canDeliver } from '../consumers/campaign.consumer.js';
import { buildEmailThreadHeaders } from '../lib/thread-headers.js';
import type { PaginatedResult } from '@nexus/shared-types';
import { NotFoundError, callInternalService } from '@nexus/service-utils';
import { TOPICS, type NexusProducer } from '@nexus/kafka';
type CommOutbox = any;
import type { CommPrisma } from '../prisma.js';
import type { EmailChannel } from '../channels/smtp.channel.js';
import type { SmsChannel } from '../channels/sms.channel.js';

function toPaginated<T>(
  rows: T[],
  total: number,
  page: number,
  limit: number
): PaginatedResult<T> {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return {
    data: rows,
    total,
    page,
    limit,
    totalPages,
    hasNextPage: page < totalPages,
    hasPrevPage: page > 1,
  };
}

/**
 * Resolves an EmailChannel that sends THROUGH a specific user MailAccount.
 * Supplied by the mail-accounts service; may throw if the account is
 * missing/inactive/uncredentialed (the send loop catches it → row FAILED).
 */
export type ResolveAccountChannel = (
  tenantId: string,
  mailAccountId: string
) => Promise<EmailChannel>;

export async function outreachAllowed(tenantId: string, entityType: string, entityId: string, channel: string, to: string) {
  const recipient = await callInternalService<{ data: {
    email?: string; phone?: string; doNotEmail: boolean; doNotCall: boolean; doNotSms?: boolean; doNotWhatsApp?: boolean;
  } }>({
    tenantId, service: 'crm-service', baseUrl: process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001',
    path: '/api/v1/internal/reporting/recipient/' + entityType + '/' + encodeURIComponent(entityId),
  }).catch(error => { if (error?.status === 404) return null; throw error; });
  const data = recipient?.data;
  if (!data) return false;
  if (channel === 'EMAIL') return data.doNotEmail === false && data.email?.trim().toLowerCase() === to.trim().toLowerCase();
  if (channel === 'WHATSAPP') return data.doNotWhatsApp === false && !!data.phone && data.phone.replace(/\D/g, '') === to.replace(/\D/g, '');
  return data.doNotCall === false && data.doNotSms === false && data.phone?.trim() === to.trim();
}

function decision(actor: string, status: string, reason: string) {
  return JSON.stringify({ actor, status, reason, occurredAt: new Date().toISOString() });
}

async function linkedEligibility(tenantId: string, row: CommOutbox): Promise<boolean | null> {
  if (row.entityType === 'QUOTE') {
    const pkg = await callInternalService<{ data: { contactId: string; signature: string } }>({
      tenantId, service: 'finance-service', baseUrl: process.env.FINANCE_SERVICE_URL ?? 'http://finance-service:3002',
      path: '/api/v1/internal/quote-delivery/' + encodeURIComponent(row.entityId),
    }).catch(error => { if (error?.status === 404) return null; throw error; });
    if (!pkg?.data?.contactId || !pkg.data.signature || !row.body.includes('grant=' + pkg.data.signature)) return false;
    return outreachAllowed(tenantId, 'CONTACT', pkg.data.contactId, 'EMAIL', row.to);
  }
  if (row.id.startsWith('cadence-')) {
    const execution = await callInternalService<{ data: boolean | null }>({
      tenantId, service: 'cadence-service', baseUrl: process.env.CADENCE_SERVICE_URL ?? 'http://cadence-service:3018',
      path: '/api/v1/internal/cadence/executions/' + encodeURIComponent(row.id.slice(8)) + '/eligible',
    });
    if (execution.data !== true) return execution.data;
  }
  return outreachAllowed(tenantId, row.entityType.toUpperCase(), row.entityId, row.channel, row.to);
}

export function createOutboxService(
  prisma: CommPrisma,
  email: EmailChannel,
  sms: SmsChannel,
  producer?: NexusProducer,
  resolveAccountChannel?: ResolveAccountChannel
) {
  async function enqueue(data: import('../../../../node_modules/.prisma/comm-client/index.js').Prisma.CommOutboxCreateInput, executionId?: string) {
    if (!executionId) return prisma.commOutbox.create({ data });
    const id = 'cadence-' + executionId;
    const tenantId = data.tenantId;
    await prisma.commOutbox.createMany({ data: [{ ...data, id }], skipDuplicates: true });
    const row = await prisma.commOutbox.findFirstOrThrow({ where: { tenantId, id } });
    if (row.entityType !== data.entityType || row.entityId !== data.entityId || row.to !== data.to || row.channel !== data.channel) {
      throw new Error('Cadence execution already queued for a different recipient');
    }
    return row;
  }

  async function publishTracking(client: CommPrisma, messageId: string, opened: boolean) {
    if (!producer) return;
    const row = await client.commOutbox.findFirst({ where: { id: messageId } });
    if (!row || row.channel !== 'EMAIL') return;
    await producer.publish(TOPICS.EMAILS, {
      type: opened ? 'email.opened' : 'email.clicked',
      tenantId: row.tenantId,
      payload: {
        messageId, to: row.to,
        ...(row.entityType === 'CAMPAIGN_MEMBER' ? { memberId: row.entityId } : {}),
        leadId: row.entityType?.toUpperCase() === 'LEAD' ? row.entityId : undefined,
      },
    });
  }

  return {
    async reportReceipts(tenantId: string, runs: string[]) {
      const groups = await prisma.commOutbox.groupBy({
        by: ['entityId', 'status'],
        where: { tenantId, channel: 'EMAIL', entityType: 'REPORT_RUN', entityId: { in: runs } },
        _count: { _all: true },
      });
      return groups.map(g => ({ run: g.entityId, status: g.status, count: g._count._all }));
    },

    async cadenceReceipts(tenantId: string, executionIds: string[]) {
      const rows = await prisma.commOutbox.findMany({
        where: { tenantId, channel: 'EMAIL', id: { in: executionIds.map(id => 'cadence-' + id) } },
        select: { id: true, status: true },
      });
      return rows.map(({ id, status }) => ({ executionId: id.slice(8), status }));
    },

    // Only trusted delivery adapters can record a final provider outcome.
    // A delayed acceptance/open must never overwrite a bounce.
    async cadenceOutcome(tenantId: string, executionId: string, status: 'BOUNCED' | 'DELIVERED', reference: string) {
      return prisma.commOutbox.updateMany({
        where: { tenantId, id: 'cadence-' + executionId, channel: 'EMAIL',
          status: { in: status === 'BOUNCED' ? ['SENT', 'DELIVERED'] : ['SENT'] } },
        data: { status, decisions: { push: decision('delivery-adapter', status, reference) } },
      });
    },

    async queueEmail(
      tenantId: string,
      args: {
        to: string;
        subject: string;
        htmlBody: string;
        textBody?: string;
        templateId?: string;
        executionId?: string;
        entityType?: string;
        entityId?: string;
        /** Optional user MailAccount to send from; null → system SMTP. */
        mailAccountId?: string;
      }
    ): Promise<CommOutbox> {
      return enqueue({
          tenantId,
          channel: 'EMAIL',
          to: args.to,
          subject: args.subject,
          body: args.htmlBody,
          templateId: args.templateId ?? null,
          mailAccountId: args.mailAccountId ?? null,
          entityType: args.entityType ?? null,
          entityId: args.entityId ?? null,
          status: 'QUEUED',
      }, args.executionId);
    },

    async queueSms(
      tenantId: string,
      args: {
        to: string;
        body: string;
        templateId?: string;
        executionId?: string;
        entityType?: string;
        entityId?: string;
      }
    ): Promise<CommOutbox> {
      return enqueue({
          tenantId,
          channel: 'SMS',
          to: args.to,
          subject: null,
          body: args.body,
          templateId: args.templateId ?? null,
          entityType: args.entityType ?? null,
          entityId: args.entityId ?? null,
          status: 'QUEUED',
      }, args.executionId);
    },

    async processQueue(tenantId: string): Promise<{ sent: number; failed: number }> {
      const rows = await (prisma as any).commOutbox.findMany({
        where: { tenantId, status: 'QUEUED' },
        orderBy: { createdAt: 'asc' },
        take: 50,
      });
      let sent = 0;
      let failed = 0;
      // Process with bounded concurrency to improve throughput under load
      const CONCURRENCY = 10;
      for (let i = 0; i < rows.length; i += CONCURRENCY) {
        const chunk = rows.slice(i, i + CONCURRENCY);
        const results = await Promise.allSettled(
          chunk.map(async (row: any): Promise<'sent' | 'skipped'> => {
            // Atomically claim the row QUEUED -> PROCESSING BEFORE sending. If a
            // second concurrent poller already claimed it, count!==1 and we bail
            // out without sending — this prevents the double-send race.
            const claim = await (prisma as any).commOutbox.updateMany({
              where: { id: row.id, tenantId, status: 'QUEUED' },
              data: { status: 'PROCESSING' },
            });
            if (claim.count !== 1) return 'skipped';
            if (row.channel !== 'EMAIL' && row.channel !== 'SMS') {
              throw new Error('Unsupported delivery channel');
            }
            if (row.channel === 'EMAIL' && row.mailAccountId && !resolveAccountChannel) {
              throw new Error('Mailbox transport unavailable');
            }
            // Resolve account credentials before the final authorization check.
            const channel = row.channel === 'EMAIL' && row.mailAccountId && resolveAccountChannel
              ? await resolveAccountChannel(tenantId, row.mailAccountId) : email;
            const campaign = row.entityType === 'CAMPAIGN_MEMBER';
            if (campaign || ['LEAD', 'CONTACT', 'QUOTE'].includes(row.entityType?.toUpperCase())) {
              const allowed = await (campaign ? canDeliver(tenantId, row.entityId!, row.to, row.id, row.subject, row.body) : linkedEligibility(tenantId, row)).catch(() => null);
              if (allowed !== true) {
                await prisma.$transaction(async tx => {
                  await tx.commOutbox.update({ where: { id: row.id, tenantId }, data: {
                    status: allowed === null ? 'HELD' : 'SUPPRESSED',
                    decisions: { push: decision('comm-service', allowed === null ? 'HELD' : 'SUPPRESSED',
                      allowed === null ? 'Eligibility unavailable' : 'Identity, consent or delivery authorization changed') },
                    errorMessage: (allowed === null ? 'Eligibility check unavailable' : 'Recipient no longer eligible or opted out')
                      + ' · comm-service · ' + new Date().toISOString(),
                  } });
                  if (campaign && allowed === false) await campaignReceipt(tx, tenantId, row.id, row.entityId!, 'SUPPRESSED');
                });
                return 'skipped';
              }
            }
            if (row.channel === 'EMAIL') {
              const thread = buildEmailThreadHeaders({
                messageKey: row.id,
                entityType: row.entityType,
                entityId: row.entityId,
              });
              await channel.send({
                to: row.to,
                subject: row.subject ?? '(no subject)',
                html: row.body,
                text: row.body.replace(/<[^>]+>/g, ' ').slice(0, 8000),
                messageId: thread.messageId,
                references: thread.references,
              });
            } else if (row.channel === 'SMS') {
              await sms.send({ to: row.to, body: row.body });
            }
            if (row.entityType === 'CAMPAIGN_MEMBER') {
              await prisma.$transaction(async tx => {
                await tx.commOutbox.update({ where: { tenantId, id: row.id }, data: { status: 'SENT', sentAt: new Date(), errorMessage: null, decisions: { push: decision('comm-service', 'SENT', 'Transport accepted') } } });
                await campaignReceipt(tx, tenantId, row.id, row.entityId, 'SENT');
              });
              return 'sent';
            }
            await (prisma as any).commOutbox.update({
              where: { id: row.id },
              data: { status: 'SENT', sentAt: new Date(), errorMessage: null, decisions: { push: decision('comm-service', 'SENT', 'Transport accepted') } },
            });
            // Nervous system: emit email.sent so crm's engagement-timeline
            // consumer logs an Activity on the linked contact/account/deal. Only
            // for entity-linked EMAILs; fire-and-forget so Kafka never blocks send.
            if (row.channel === 'EMAIL' && producer && row.entityId) {
              const et = String(row.entityType ?? '').toUpperCase();
              const link: Record<string, string> = {};
              if (et === 'CONTACT') link.contactId = row.entityId;
              else if (et === 'LEAD') link.leadId = row.entityId;
              else if (et === 'ACCOUNT') link.accountId = row.entityId;
              else if (et === 'DEAL') link.dealId = row.entityId;
              void producer
                .publish(TOPICS.EMAILS, {
                  type: 'email.sent',
                  tenantId,
                  payload: {
                    messageId: row.id,
                    direction: 'OUTBOUND',
                    subject: row.subject ?? '',
                    to: row.to,
                    ...link,
                    occurredAt: new Date().toISOString(),
                  },
                })
                .catch(() => undefined);
            }
            return 'sent';
          })
        );
        for (let r = 0; r < results.length; r++) {
          const res = results[r];
          if (res.status === 'fulfilled') {
            // 'skipped' → another poller claimed the row; don't count it.
            if (res.value === 'sent') sent += 1;
          } else {
            const rejected = res as PromiseRejectedResult;
            const msg = rejected.reason instanceof Error
              ? rejected.reason.message
              : String(rejected.reason);
            if (chunk[r].entityType === 'CAMPAIGN_MEMBER') {
              const row = chunk[r];
              await prisma.$transaction(async tx => {
                const updated = await tx.commOutbox.updateMany({ where: { tenantId, id: row.id, status: 'PROCESSING' },
                  data: { status: 'FAILED', errorMessage: msg, decisions: { push: decision('comm-service', 'FAILED', 'Delivery unconfirmed. Reconcile before replay.') } } });
                if (updated.count) await campaignReceipt(tx, tenantId, row.id, row.entityId, 'FAILED');
              });
              failed++;
              continue;
            }
            await (prisma as any).commOutbox.update({
              where: { id: chunk[r].id },
              data: { status: 'FAILED', errorMessage: msg, decisions: { push: decision('comm-service', 'FAILED', 'Delivery unconfirmed. Reconcile before replay.') } },
            });
            failed += 1;
          }
        }
      }
      return { sent, failed };
    },

    /**
     * Mark an email opened. PUBLIC path (the tracking webhook): the caller supplies
     * the tenant-bound client, because the route resolves the tenant from the row the
     * tracking token names. With no tenant in scope the policies match nothing and the
     * update silently changes zero rows, which is the bug this parameter fixes.
     */
    async trackOpen(messageId: string, client: any = prisma): Promise<void> {
      const result = await client.commOutbox.updateMany({
        where: { id: messageId, openedAt: null, status: { notIn: ['BOUNCED', 'SUPPRESSED', 'HELD', 'FAILED'] } },
        data: { openedAt: new Date(), status: 'DELIVERED' },
      });
      if (result.count) await publishTracking(client, messageId, true);
    },

    /** Mark an email link clicked. See trackOpen for why the client is a parameter. */
    async trackClick(messageId: string, client: any = prisma): Promise<void> {
      const result = await client.commOutbox.updateMany({
        where: { id: messageId, clickedAt: null },
        data: { clickedAt: new Date() },
      });
      if (result.count) await publishTracking(client, messageId, false);
    },

    async retryHeld(tenantId: string, id: string, actor = 'comm-service') {
      return prisma.commOutbox.updateMany({
        where: { tenantId, id, entityType: { in: ['CAMPAIGN_MEMBER', 'CONTACT', 'LEAD', 'contact', 'lead', 'QUOTE'] }, status: 'HELD', sentAt: null },
        data: { status: 'QUEUED', errorMessage: null, decisions: { push: decision(actor, 'QUEUED', 'Recheck held delivery') } },
      });
    },

    async listOutbox(
      tenantId: string,
      filters: {
        campaignOnly?: boolean;
        status?: string;
        channel?: string;
        dateFrom?: Date;
        dateTo?: Date;
      },
      pagination: { page: number; limit: number }
    ): Promise<PaginatedResult<CommOutbox>> {
      const where: any = { tenantId };
      if (filters.campaignOnly) where.entityType = 'CAMPAIGN_MEMBER';
      if (filters.status) where.status = filters.status;
      if (filters.channel) where.channel = filters.channel;
      if (filters.dateFrom || filters.dateTo) {
        where.createdAt = {};
        if (filters.dateFrom) where.createdAt.gte = filters.dateFrom;
        if (filters.dateTo) where.createdAt.lte = filters.dateTo;
      }
      const { page, limit } = pagination;
      const [total, data] = await Promise.all([
        (prisma as any).commOutbox.count({ where }),
        (prisma as any).commOutbox.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      return toPaginated(data, total, page, limit);
    },

    async getById(tenantId: string, id: string): Promise<CommOutbox> {
      const row = await (prisma as any).commOutbox.findFirst({ where: { id, tenantId } });
      if (!row) throw new NotFoundError('CommOutbox', id);
      return row;
    },
  };
}
