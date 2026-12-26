import { createHash } from 'node:crypto';
import type { CampaignPrisma } from '../prisma.js';

type MemberStatus = 'PENDING' | 'SENT' | 'OPENED' | 'CLICKED' | 'BOUNCED' | 'UNSUBSCRIBED' | 'CONVERTED';

// Monotonic engagement funnel: a member never moves "backwards" (an OPENED
// member that later bounces stays at its furthest stage). Used to avoid
// clobbering a richer status with a lesser one when events arrive out of order.
const RANK: Record<MemberStatus, number> = {
  PENDING: 0,
  SENT: 1,
  BOUNCED: 2,
  UNSUBSCRIBED: 3,
  OPENED: 4,
  CLICKED: 5,
  CONVERTED: 6,
};

interface EngagementEvent {
  tenantId: string;
  payload: unknown;
}

export function createEngagementService(prisma: CampaignPrisma) {
  async function record(tenantId: string, memberId: string, type: string, status?: MemberStatus,
    stamp?: string, sentAt = new Date(), evidence: Record<string, string> = {}) {
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "CampaignMember" WHERE id=${memberId} AND "tenantId"=${tenantId} FOR UPDATE`;
      const member = await tx.campaignMember.findFirst({ where: { tenantId, id: memberId } });
      if (!member) return;
      const id = createHash('sha256').update(JSON.stringify([tenantId, memberId, type])).digest('hex');
      const result = await tx.campaignEvent.createMany({
        data: [{ id, tenantId, campaignId: member.campaignId, memberId, type, data: evidence }], skipDuplicates: true,
      });
      if (!result.count || !status || !stamp) return;
      await tx.campaignMember.update({ where: { id: memberId, tenantId }, data: {
        ...(RANK[status] > RANK[member.status] ? { status } : {}), [stamp]: sentAt,
      } });
    });
  }

  return {
    async handleReceipt(event: EngagementEvent) {
      const p = event.payload as { memberId: string; status: string; occurredAt: string; messageId?: string; actor?: string; reason?: string };
      if (!p?.memberId || !['SUPPRESSED','FAILED','SENT'].includes(p.status)) return;
      const evidence = { messageId: p.messageId ?? '', actor: p.actor ?? 'comm-service', reason: p.reason ?? p.status, occurredAt: p.occurredAt };
      if (p.status === 'SENT') return record(event.tenantId, p.memberId, 'email.sent', 'SENT', 'sentAt', new Date(p.occurredAt), evidence);
      return record(event.tenantId, p.memberId, 'delivery.' + p.status.toLowerCase(), undefined, undefined, new Date(p.occurredAt), evidence);
    },

    async handleEmailEvent(type: string, event: EngagementEvent) {
      const p = event.payload as { memberId?: string };
      // A shared email address is not evidence of a campaign interaction.
      if (!p?.memberId) return;
      if (type === 'email.sent') return record(event.tenantId, p.memberId, type, 'SENT', 'sentAt');
      if (type === 'email.opened') return record(event.tenantId, p.memberId, type, 'OPENED', 'openedAt');
      if (type === 'email.clicked') return record(event.tenantId, p.memberId, type, 'CLICKED', 'clickedAt');
      if (type === 'email.bounced') return record(event.tenantId, p.memberId, type, 'BOUNCED', 'bouncedAt');
      if (type === 'email.unsubscribed') return record(event.tenantId, p.memberId, type, 'UNSUBSCRIBED', 'unsubscribedAt');
    },

    // Last eligible click wins. Never infer an open or click from a CRM edit.
    async handleDealEvent(type: string, event: EngagementEvent) {
      if (type !== 'deal.won') return;
      const { tenantId } = event;
      const p = event.payload as { dealId: string; contactId?: string; primaryContactId?: string; leadId?: string; currency?: string; amountExact?: string };
      const ids = [p?.contactId,p?.primaryContactId,p?.leadId].filter((v): v is string => !!v);
      if (!p?.dealId || !ids.length) return;
      const wonAt = new Date((event as EngagementEvent & { timestamp?: string }).timestamp ?? Date.now());
      await prisma.$transaction(async tx => {
        const touches = await tx.campaignMember.findMany({
          where: { tenantId, entityId: { in: ids }, sentAt: { lte: wonAt }, clickedAt: { lte: wonAt },
            bouncedAt: null, unsubscribedAt: null, campaign: { deletedAt: null } },
          orderBy: [{ clickedAt: 'desc' }, { id: 'asc' }],
        });
        const eligible = touches.filter(t => t.clickedAt! >= t.sentAt! &&
          (t.entityType === 'LEAD' ? t.entityId === p.leadId : [p.contactId, p.primaryContactId].includes(t.entityId)));
        const member = eligible[0];
        if (!member) return;
        const id = createHash('sha256').update(JSON.stringify([tenantId,'won',p.dealId])).digest('hex');
        const inserted = await tx.campaignEvent.createMany({ skipDuplicates: true,
          data: [{ id, tenantId, campaignId: member.campaignId, memberId: member.id, type: 'converted', data: {
            dealId: p.dealId, amount: p.amountExact ?? null, currency: p.currency ?? null,
            // Freeze eligible touches in last-to-first order in the same idempotent receipt.
            // Later bounces, clicks and opt-outs must not rewrite the original journey.
            touchCampaigns: eligible.map(t => t.campaignId),
          } }],
        });
        if (!inserted.count) return;
        // Credit only the last eligible click, atomically with its conversion.
        if (p.amountExact && p.currency) {
          await tx.campaignAttribution.createMany({
            skipDuplicates: true,
            data: [{
              tenantId, campaignId: member.campaignId, dealId: p.dealId,
              contactId: member.entityType === 'CONTACT' ? member.entityId : null,
              amount: p.amountExact, currency: p.currency,
            }],
          });
        }
        const influenced = new Map(eligible.slice(1).filter(t => t.campaignId !== member.campaignId).map(t => [t.campaignId, t]));
        if (influenced.size) await tx.campaignEvent.createMany({ data: [...influenced.values()].map(t => ({
          tenantId, campaignId: t.campaignId, memberId: t.id, type: 'influenced', data: { dealId: p.dealId },
        })) });
        await tx.campaignMember.updateMany({
          where: { tenantId, id: member.id, convertedAt: null },
          data: { status: 'CONVERTED', convertedAt: wonAt, convertedDealId: p.dealId },
        });
      });
    },
  };
}
