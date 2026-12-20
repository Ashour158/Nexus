import { NexusError } from '@nexus/service-utils';
import type { CampaignPrisma } from '../prisma.js';
import { NexusProducer, TOPICS } from '@nexus/kafka';

export type MemberEntity = 'LEAD' | 'CONTACT';

export interface MemberInput {
  entityType: MemberEntity;
  entityId: string;
  email: string;
}

export function createMembersService(prisma: CampaignPrisma, producer: NexusProducer) {
  async function editable(tx: Pick<CampaignPrisma, '$queryRaw' | 'campaign'>, tenantId: string, campaignId: string) {
    await tx.$queryRaw`SELECT id FROM "Campaign" WHERE id=${campaignId} AND "tenantId"=${tenantId} FOR UPDATE`;
    const campaign = await tx.campaign.findFirst({ where: { tenantId, id: campaignId, deletedAt: null } });
    if (campaign && (campaign.startedAt || !['DRAFT', 'SCHEDULED'].includes(campaign.status))) {
      throw new NexusError('AUDIENCE_FROZEN', 'The audience is locked. Create a new campaign for changes.', 409);
    }
    return campaign;
  }

  return {
    async list(tenantId: string, campaignId: string, status: string | undefined, page: number, limit: number) {
      const where = { tenantId, campaignId, ...(status ? { status: status as any } : {}) };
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
    async add(tenantId: string, campaignId: string, members: MemberInput[]) {
      const result = await prisma.$transaction(async tx => {
        if (!await editable(tx, tenantId, campaignId)) return null;
        const result = await tx.campaignMember.createMany({
          data: members.map(m => ({
            tenantId, campaignId, entityType: m.entityType, entityId: m.entityId, email: m.email.trim().toLowerCase(),
          })),
          skipDuplicates: true,
        });
        if (result.count) await tx.campaignEvent.create({
          data: { tenantId, campaignId, type: 'audience.added', data: { added: result.count, requested: members.length } },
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
        where: { tenantId, id, sentAt: null, campaign: { status: 'RUNNING', deletedAt: null } },
        select: { email: true, entityId: true, entityType: true },
      });
      if (!member) return null;
      const suppressed = await prisma.campaignMember.findFirst({ where: {
        tenantId, email: { equals: member.email, mode: 'insensitive' },
        OR: [{ unsubscribedAt: { not: null } }, { bouncedAt: { not: null } }],
      }, select: { id: true } });
      return suppressed ? null : member;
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
