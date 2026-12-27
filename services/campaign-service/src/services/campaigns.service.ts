import { createHash } from 'node:crypto';
import { NexusError } from '@nexus/service-utils';
import type { CampaignPrisma } from '../prisma.js';
import type { Prisma } from '../../../../node_modules/.prisma/campaign-client/index.js';
import { NexusProducer, TOPICS } from '@nexus/kafka';

// The batch writer below persists this event with createMany.
export const OUTBOX_MUTATION_PUBLISHES = [{ topic: TOPICS.EMAILS, eventType: 'campaign.send.requested' }] as const;

export type CampaignType = 'EMAIL' | 'SOCIAL' | 'EVENT' | 'WEBINAR' | 'PAID' | 'OTHER';
export type CampaignStatus = 'DRAFT' | 'SCHEDULED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'ARCHIVED';

// Allowed state-machine transitions. A campaign flows
// DRAFT → SCHEDULED → RUNNING → PAUSED/COMPLETED → ARCHIVED, with a few
// pragmatic back-edges (unschedule, resume, complete-from-running).
const TRANSITIONS: Record<CampaignStatus, CampaignStatus[]> = {
  DRAFT: ['SCHEDULED', 'RUNNING', 'ARCHIVED'],
  SCHEDULED: ['RUNNING', 'PAUSED', 'DRAFT', 'ARCHIVED'],
  RUNNING: ['PAUSED', 'COMPLETED', 'ARCHIVED'],
  PAUSED: ['RUNNING', 'COMPLETED', 'ARCHIVED'],
  COMPLETED: ['ARCHIVED'],
  ARCHIVED: [],
};

export interface CampaignCreateInput {
  name: string;
  type?: CampaignType;
  subject?: string;
  fromName?: string;
  fromEmail?: string;
  contentHtml?: string;
  templateId?: string;
  scheduledAt?: string;
  budget?: number;
  ownerId: string;
  tags?: string[];
  customFields?: Record<string, unknown>;
}

export interface CampaignListFilters {
  type?: CampaignType;
  status?: CampaignStatus;
  ownerId?: string;
  search?: string;
  page: number;
  limit: number;
}

export function createCampaignsService(prisma: CampaignPrisma, producer: NexusProducer) {
  async function publish(topic: string, type: string, tenantId: string, payload: unknown) {
    try {
      await producer.publish(topic, { type, tenantId, payload });
    } catch {
      /* never let an event publish failure break the request path */
    }
  }

  return {
    async list(tenantId: string, f: CampaignListFilters) {
      const where: Prisma.CampaignWhereInput = {
        tenantId,
        deletedAt: null,
        ...(f.type ? { type: f.type } : {}),
        ...(f.status ? { status: f.status } : {}),
        ...(f.ownerId ? { ownerId: f.ownerId } : {}),
        ...(f.search
          ? {
              OR: [
                { name: { contains: f.search, mode: 'insensitive' } },
                { subject: { contains: f.search, mode: 'insensitive' } },
              ],
            }
          : {}),
      };
      const [total, items] = await Promise.all([
        prisma.campaign.count({ where }),
        prisma.campaign.findMany({
          where,
          include: { _count: { select: { members: true } } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (f.page - 1) * f.limit,
          take: f.limit,
        }),
      ]);
      return {
        items: items.map((c) => ({ ...c, memberCount: c._count.members })),
        pagination: { page: f.page, limit: f.limit, total, totalPages: Math.ceil(total / f.limit) },
      };
    },

    async get(tenantId: string, id: string) {
      const campaign = await prisma.campaign.findFirst({
        where: { tenantId, id, deletedAt: null },
        include: { _count: { select: { members: true } } },
      });
      return campaign && { ...campaign, memberCount: campaign._count.members };
    },

    async create(tenantId: string, input: CampaignCreateInput) {
      const campaign = await prisma.campaign.create({
        data: {
          tenantId,
          name: input.name,
          type: input.type ?? 'EMAIL',
          subject: input.subject ?? null,
          fromName: input.fromName ?? null,
          fromEmail: input.fromEmail ?? null,
          contentHtml: input.contentHtml ?? null,
          templateId: input.templateId ?? null,
          scheduledAt: input.scheduledAt ? new Date(input.scheduledAt) : null,
          budget: input.budget ?? null,
          ownerId: input.ownerId,
          tags: input.tags ?? [],
          customFields: (input.customFields ?? {}) as Prisma.InputJsonValue,
        },
      });
      await publish(TOPICS.ANALYTICS, 'campaign.created', tenantId, {
        campaignId: campaign.id,
        name: campaign.name,
        type: campaign.type,
        ownerId: campaign.ownerId,
      });
      return campaign;
    },

    async update(tenantId: string, id: string, input: Partial<CampaignCreateInput>) {
      const existing = await prisma.campaign.findFirst({ where: { tenantId, id, deletedAt: null } });
      if (!existing) return null;
      if ((existing.startedAt || existing.status !== 'DRAFT') &&
          [input.subject,input.contentHtml,input.fromEmail,input.fromName,input.type,input.templateId,input.scheduledAt].some(v=>v!==undefined)) {
        throw new NexusError('CAMPAIGN_LOCKED', 'Return to draft before changing the message or schedule.', 422);
      }
      const data: Prisma.CampaignUpdateInput = {};
      if (input.name !== undefined) data.name = input.name;
      if (input.type !== undefined) data.type = input.type;
      if (input.subject !== undefined) data.subject = input.subject;
      if (input.fromName !== undefined) data.fromName = input.fromName;
      if (input.fromEmail !== undefined) data.fromEmail = input.fromEmail;
      if (input.contentHtml !== undefined) data.contentHtml = input.contentHtml;
      if (input.templateId !== undefined) data.templateId = input.templateId;
      if (input.scheduledAt !== undefined) data.scheduledAt = input.scheduledAt ? new Date(input.scheduledAt) : null;
      if (input.budget !== undefined) data.budget = input.budget;
      if (input.ownerId !== undefined) data.ownerId = input.ownerId;
      if (input.tags !== undefined) data.tags = input.tags;
      if (input.customFields !== undefined) data.customFields = input.customFields as Prisma.InputJsonValue;
      const campaign = await prisma.campaign.update({ where: { id, tenantId, deletedAt:null, updatedAt:existing.updatedAt }, data });
      await publish(TOPICS.ANALYTICS, 'campaign.updated', tenantId, { campaignId: id });
      return campaign;
    },

    async softDelete(tenantId: string, id: string) {
      const existing = await prisma.campaign.findFirst({ where: { tenantId, id, deletedAt: null } });
      if (!existing) return null;
      return prisma.campaign.update({ where: { id }, data: { deletedAt: new Date() } });
    },

    async restore(tenantId: string, id: string) {
      const existing = await prisma.campaign.findFirst({ where: { tenantId, id, deletedAt: { not: null } } });
      if (!existing) return null;
      return prisma.campaign.update({ where: { id }, data: { deletedAt: null } });
    },

    async changeStatus(tenantId: string, id: string, target: CampaignStatus) {
      const existing = await prisma.campaign.findFirst({ where: { tenantId, id, deletedAt: null } });
      if (!existing) return { error: 'NOT_FOUND' as const };
      const from = existing.status as CampaignStatus;
      if (from === target) return { campaign: existing };
      if (!TRANSITIONS[from].includes(target)) {
        return { error: 'INVALID_TRANSITION' as const, from, to: target };
      }
      if (target === 'SCHEDULED' && (!existing.scheduledAt || existing.scheduledAt <= new Date())) {
        throw new NexusError('SCHEDULE_REQUIRED', 'Choose a future launch time before scheduling.', 422);
      }
      if ((target === 'SCHEDULED' || target === 'RUNNING') && !existing.startedAt && existing.type === 'EMAIL') {
        if (!existing.subject?.trim() || !existing.contentHtml?.trim()) {
          throw new NexusError('CAMPAIGN_CONTENT_REQUIRED','Add a subject and message before launch.',422);
        }
        const audience = await prisma.campaignMember.findFirst({
          where: { tenantId, campaignId: id, status: 'PENDING', sentAt: null, email: {not: ''} },
          select: {id:true},
        });
        if (!audience) throw new NexusError('NO_RECIPIENTS','Add an audience before launch.',422);
      }
      const data: Prisma.CampaignUpdateInput = { status: target };
      if (target === 'RUNNING' && !existing.startedAt) data.startedAt = new Date();
      if (target === 'COMPLETED') data.completedAt = new Date();
      const campaign = await prisma.campaign.update({ where: { id, tenantId, deletedAt:null, updatedAt:existing.updatedAt }, data });
      await prisma.campaignEvent.create({
        data: { tenantId, campaignId: id, type: 'status_changed', data: { from, to: target } },
      });
      await publish(TOPICS.ANALYTICS, 'campaign.status_changed', tenantId, { campaignId: id, from, to: target });
      return { campaign };
    },


    // Persist one delivery intent per address in the same transaction as the
    // state change. Retrying launch cannot generate a second send for a member.
    async send(tenantId: string, id: string, dueAt?: Date) {
      return prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "Campaign" WHERE id=${id} AND "tenantId"=${tenantId} FOR UPDATE`;
        const existing = await tx.campaign.findFirst({ where: { tenantId, id, deletedAt: null } });
        if (!existing) return { error: 'NOT_FOUND' as const };
        // Recheck inside the launch lock in case a user paused or moved the schedule.
        if (dueAt && (existing.status !== 'SCHEDULED' || !existing.scheduledAt || existing.scheduledAt > dueAt)) {
          return { error: 'INVALID_TRANSITION' as const, from: existing.status, to: 'RUNNING' as const };
        }
        const from = existing.status;
        if (from !== 'RUNNING' && !TRANSITIONS[from].includes('RUNNING')) {
          return { error: 'INVALID_TRANSITION' as const, from, to: 'RUNNING' as const };
        }
        // The first successful launch freezes the campaign. Even after an
        // outbox retention purge a retry cannot create a fresh send.
        if (existing.startedAt && await tx.campaignEvent.findFirst({ where: { tenantId, campaignId: id, type: 'queued' } })) {
          return { campaign: existing, requested: 0 };
        }
        const subject = existing.subject?.trim();
        const contentHtml = existing.contentHtml?.trim();
        if (existing.type !== 'EMAIL' || !subject || !contentHtml) {
          throw new NexusError('CAMPAIGN_CONTENT_REQUIRED', 'Provide an email campaign with a subject and rendered body before sending.', 422);
        }
        const members = await tx.campaignMember.findMany({
          where: { tenantId, campaignId: id, status: 'PENDING', sentAt: null },
          orderBy: { id: 'asc' }, take: 10001,
        });
        if (members.length > 10000) throw new NexusError('AUDIENCE_TOO_LARGE', 'Split this audience into campaigns of at most 10,000 members.', 422);
        const blocked = await tx.campaignMember.findMany({
          where: { tenantId, OR: [{ bouncedAt: { not: null } }, { unsubscribedAt: { not: null } }] },
          select: { email: true }, distinct: ['email'],
        });
        const excluded = new Set(blocked.map(m => m.email.trim().toLowerCase()));
        const rows = members.flatMap(m => {
          const email = m.email.trim().toLowerCase();
          if (!email || excluded.has(email)) return [];
          excluded.add(email);
          const deliveryId = createHash('sha256').update(JSON.stringify([tenantId,id,email])).digest('hex');
          return [{
            tenantId, id: deliveryId, ...OUTBOX_MUTATION_PUBLISHES[0], key: tenantId, aggregateId: id,
            headers: { eventType: 'campaign.send.requested', tenantId, source: 'campaign-service' },
            payload: { deliveryId, campaignId: id, memberId: m.id, entityType: m.entityType, entityId: m.entityId, email, subject, contentHtml },
          }];
        });
        if (!rows.length && from !== 'RUNNING') throw new NexusError('NO_RECIPIENTS','No eligible pending recipients.',422);
        let requested = 0;
        for (let offset = 0; offset < rows.length; offset += 100) {
          const batch = await tx.outboxMessage.createMany({ data: rows.slice(offset, offset + 100).map(row => ({ ...row, tenantId })), skipDuplicates: true });
          requested += batch.count;
        }
        if (!requested) return { campaign: existing, requested: 0 };
        const campaign = await tx.campaign.update({
          where: { id, tenantId }, data: { status: 'RUNNING', startedAt: existing.startedAt ?? new Date() },
        });
        await tx.outboxMessage.create({ data: {
          topic: TOPICS.ANALYTICS, tenantId, aggregateId: id,
          eventType: 'campaign.launched', headers: { eventType: 'campaign.launched', source: 'campaign-service', tenantId },
          payload: { campaignId: id, memberCount: requested },
        } });
        await tx.campaignEvent.create({
          data: { tenantId, campaignId: id, type: 'queued', data: { requested, excluded: members.length - requested, memberIds: rows.map(row => row.payload.memberId) } },
        });
        return { campaign, requested };
      }, { timeout: 30000 });
    },
  };
}
