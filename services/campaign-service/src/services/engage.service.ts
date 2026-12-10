import { NotFoundError } from '@nexus/service-utils';
import type { CampaignPrisma } from '../prisma.js';

export interface EngageInput {
  entityId: string;
  entityType?: string;
  email?: string;
  journeyId?: string;
  executionId?: string;
}

/**
 * Recording that a campaign reached somebody.
 *
 * This is the one write a marketing journey step makes at campaign-service: the
 * member row (created, or moved to SENT) plus an engagement event. It is
 * idempotent per person, so a journey that reaches the same contact twice does
 * not create two members and a campaign's member count stays honest.
 */
export function createEngageService(prisma: CampaignPrisma) {
  return {
    async engage(tenantId: string, campaignId: string, input: EngageInput) {
      const campaign = await prisma.campaign.findFirst({ where: { tenantId, id: campaignId, deletedAt: null } });
      if (!campaign) throw new NotFoundError('Campaign');

      const entityType = (input.entityType ?? 'CONTACT').toUpperCase() === 'LEAD' ? 'LEAD' : 'CONTACT';
      const existing = await prisma.campaignMember.findFirst({
        where: { tenantId, campaignId, entityType: entityType as any, entityId: input.entityId },
      });

      const member = existing
        ? await prisma.campaignMember.update({
            where: { id: existing.id },
            data: {
              // Never walk a member backwards out of a stronger state.
              ...(existing.status === 'PENDING' || existing.status === 'SENT' ? { status: 'SENT' as any } : {}),
              sentAt: existing.sentAt ?? new Date(),
            },
          })
        : await prisma.campaignMember.create({
            data: {
              tenantId,
              campaignId,
              entityType: entityType as any,
              entityId: input.entityId,
              email: input.email ?? '',
              status: 'SENT',
              sentAt: new Date(),
            },
          });

      await prisma.campaignEvent.create({
        data: {
          tenantId,
          campaignId,
          memberId: member.id,
          type: 'campaign.sent',
          data: { journeyId: input.journeyId ?? null, executionId: input.executionId ?? null } as any,
        },
      });

      return { memberId: member.id, alreadyMember: Boolean(existing), status: member.status };
    },
  };
}
