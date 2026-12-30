import type { SegmentRecordSource } from '../segmentation/record-source.js';
import { createHash } from 'node:crypto';
import { NexusError } from '@nexus/service-utils';
import type { CampaignPrisma } from '../prisma.js';
import { NexusProducer, TOPICS } from '@nexus/kafka';

export type MemberEntity = 'LEAD' | 'CONTACT';

export interface MemberInput {
  entityType: MemberEntity;
  entityId: string;
  email: string;
}

export function createMembersService(prisma: CampaignPrisma, producer: NexusProducer, checkAudience?: (tenantId: string, members: MemberInput[]) => Promise<void>, records?: SegmentRecordSource) {
  async function editable(tx: Pick<CampaignPrisma, '$queryRaw' | 'campaign'>, tenantId: string, campaignId: string) {
    await tx.$queryRaw`SELECT id FROM "Campaign" WHERE id=${campaignId} AND "tenantId"=${tenantId} FOR UPDATE`;
    const campaign = await tx.campaign.findFirst({ where: { tenantId, id: campaignId, deletedAt: null } });
    if (campaign && (campaign.startedAt || !['DRAFT', 'SCHEDULED'].includes(campaign.status))) {
      throw new NexusError('AUDIENCE_FROZEN', 'The audience is locked. Create a new campaign for changes.', 409);
    }
    return campaign;
  }

  return {
    async list(tenantId: string, campaignId: string, status: string | undefined, page: number, limit: number, memberId?: string) {
      const where = { tenantId, campaignId, ...(memberId && { id: memberId }), ...(status ? { status: status as any } : {}) };
      // Saved email addresses are delivery snapshots, not grants. Resolve both
      // identity and current field visibility through the caller's CRM session.
      if (records) {
        const types = await prisma.campaignMember.findMany({ where, distinct: ['entityType'], select: { entityType: true } });
        const visible = new Map<string, string>();
        const allowed = [];
        for (const { entityType } of types) {
          if (entityType !== 'LEAD' && entityType !== 'CONTACT') continue;
          const rows = await records.list(tenantId, entityType === 'LEAD' ? 'lead' : 'contact', true);
          for (const row of rows) visible.set(entityType + '/' + row.id, typeof row.email === 'string' ? row.email : '');
          allowed.push({ entityType, entityId: { in: rows.map(row => String(row.id)) } });
        }
        const scoped = { ...where, OR: allowed };
        const [total, pageRows] = await Promise.all([
          prisma.campaignMember.count({ where: scoped }),
          prisma.campaignMember.findMany({ where: scoped, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
            skip: (page - 1) * limit, take: limit }),
        ]);
        const items = pageRows.map(row => ({ ...row, email: visible.get(row.entityType + '/' + row.entityId) ?? '' }));
        return { items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
      }
      const [total, items] = await Promise.all([
        prisma.campaignMember.count({ where }),
        prisma.campaignMember.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip: (page - 1) * limit,
          take: limit,
        }),
      ]);
      return { items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
    },

    // Bulk-add members. Deduplicates against the composite unique
    // (tenantId, campaignId, entityType, entityId) via skipDuplicates and
    // returns how many rows were actually inserted.
    async add(tenantId: string, campaignId: string, members: MemberInput[], audience?: { id: string; updatedAt: Date }) {
      if (checkAudience) {
        await checkAudience(tenantId, members);
        const excluded = await prisma.campaignMember.findFirst({ where: {
          tenantId, email: { in: members.map(m => m.email.trim().toLowerCase()), mode: 'insensitive' },
          OR: [{ unsubscribedAt: { not: null } }, { bouncedAt: { not: null } }],
        }, select: { id: true } });
        if (excluded) throw new NexusError('AUDIENCE_INELIGIBLE', 'Remove unsubscribed or bounced recipients.', 422);
      }
      const result = await prisma.$transaction(async tx => {
        if (!await editable(tx, tenantId, campaignId)) return null;
        if (audience) {
          await tx.$queryRaw`SELECT id FROM "Segment" WHERE id=${audience.id} AND "tenantId"=${tenantId} FOR UPDATE`;
          if (!await tx.segment.findFirst({ where: { tenantId, id: audience.id, updatedAt: audience.updatedAt,
            status: 'ACTIVE', lastEvaluatedAt: { not: null }, deletedAt: null } })) {
            throw new NexusError('AUDIENCE_CHANGED', 'Review the new audience before attaching this segment.', 409);
          }
        }
        const current = await tx.campaignMember.findMany({ where: { tenantId, campaignId }, select: { email: true, entityType: true, entityId: true } });
        const emails = new Set(current.map(m => m.email.trim().toLowerCase()));
        const identities = new Set(current.map(m => m.entityType + '/' + m.entityId));
        const additions = members.filter(m => {
          const email = m.email.trim().toLowerCase();
          const key = m.entityType + '/' + m.entityId;
          if (emails.has(email) || identities.has(key)) return false;
          emails.add(email);
          identities.add(key);
          return true;
        });
        if (current.length + additions.length > 10000) {
          throw new NexusError('AUDIENCE_TOO_LARGE', 'A campaign can contain up to 10,000 members.', 422);
        }
        const result = await tx.campaignMember.createMany({
          data: additions.map(m => ({
            tenantId, campaignId, entityType: m.entityType, entityId: m.entityId, email: m.email.trim().toLowerCase(),
          })),
          skipDuplicates: true,
        });
        if (result.count) await tx.campaignEvent.create({
          data: { tenantId, campaignId, type: 'audience.added', data: { added: result.count, requested: members.length, totalAfter: current.length + result.count } },
        });
        return result;
      });
      if (!result) return { error: 'NOT_FOUND' as const };
      try {
        await producer.publish(TOPICS.ANALYTICS, {
          type: 'campaign.member_added',
          tenantId,
          payload: { campaignId, added: result.count, requested: members.length },
        });
      } catch {
        /* ignore publish errors */
      }
      return { added: result.count, requested: members.length };
    },

    async excluded(tenantId: string, emails: string[]) {
      const blocked = await prisma.campaignMember.findMany({
        where: { tenantId, email: { in: emails, mode: 'insensitive' },
          OR: [{ unsubscribedAt: { not: null } }, { bouncedAt: { not: null } }] },
        select: { email: true }, distinct: ['email'],
      });
      return blocked.map(row => row.email.trim().toLowerCase());
    },

    async eligibility(tenantId: string, id: string) {
      const member = await prisma.campaignMember.findFirst({
        where: { tenantId, id, status: 'PENDING', sentAt: null, campaign: { tenantId, status: 'RUNNING', deletedAt: null } },
        select: { campaignId: true, email: true, entityId: true, entityType: true },
      });
      if (!member) return null;
      const suppressed = await prisma.campaignMember.findFirst({ where: {
        tenantId, email: { equals: member.email, mode: 'insensitive' },
        OR: [{ unsubscribedAt: { not: null } }, { bouncedAt: { not: null } }],
      }, select: { id: true } });
      if (suppressed) return null;
      const email = member.email.trim().toLowerCase();
      const deliveryId = createHash('sha256').update(JSON.stringify([tenantId, member.campaignId, email])).digest('hex');
      const intent = await prisma.outboxMessage.findFirst({
        where: { tenantId, id: deliveryId, aggregateId: member.campaignId, eventType: 'campaign.send.requested' },
        select: { payload: true },
      });
      const data = intent?.payload as { memberId?: string; subject?: string; contentHtml?: string } | undefined;
      if (!data || data.memberId !== id || !data.subject || !data.contentHtml) return null;
      const contentDigest = createHash('sha256').update(JSON.stringify([data.subject, data.contentHtml])).digest('hex');
      return { ...member, deliveryId, contentDigest };
    },

    async disposition(tenantId: string, campaignId: string, id: string, type: 'BOUNCED' | 'UNSUBSCRIBED') {
      return prisma.$transaction(async tx => {
        const stamp = type === 'BOUNCED' ? 'bouncedAt' : 'unsubscribedAt';
        const member = await tx.campaignMember.findFirst({ where: { tenantId, id, campaignId } });
        if (!member) return false;
        const updated = await tx.campaignMember.updateMany({
          where: { tenantId, id, campaignId, [stamp]: null }, data: { [stamp]: new Date(), status: type },
        });
        if (updated.count) await tx.campaignEvent.create({
          data: { tenantId, campaignId, memberId: id, type: 'email.' + type.toLowerCase() },
        });
        return true;
      });
    },

    async remove(tenantId: string, campaignId: string, memberId: string) {
      return prisma.$transaction(async tx => {
        if (!await editable(tx, tenantId, campaignId)) return { error: 'NOT_FOUND' as const };
        const existing = await tx.campaignMember.findFirst({ where: { tenantId, id: memberId, campaignId } });
        if (!existing) return { error: 'NOT_FOUND' as const };
        if (existing.unsubscribedAt || existing.bouncedAt || existing.sentAt) return { error: 'LOCKED' as const };
        await tx.campaignMember.delete({ where: { tenantId, id: memberId, unsubscribedAt: null, bouncedAt: null, sentAt: null } });
        await tx.campaignEvent.create({ data: { tenantId, campaignId, type: 'audience.removed',
          data: { memberId, entityType: existing.entityType, entityId: existing.entityId } } });
        return { deleted: true };
      });
    },
  };
}
