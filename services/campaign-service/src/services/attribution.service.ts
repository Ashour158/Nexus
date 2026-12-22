import { createHash } from 'node:crypto';
import { BusinessRuleError, NotFoundError } from '@nexus/service-utils';
import type { CampaignPrisma } from '../prisma.js';

export interface AttributionInput {
  campaignId: string;
  dealId: string;
  contactId?: string;
  amount: number | string;
  currency?: string;
  model?: string;
  source?: string;
}

/**
 * Attribution: the money a campaign is credited with.
 *
 * A row is one won deal credited to one campaign, unique per (tenant, campaign,
 * deal), so a deal cannot be counted twice by the same campaign however many
 * times the event arrives. Amounts are stored as decimals and summed as numbers
 * on read, because a campaign number that drifts by rounding is worse than no
 * number.
 */
export function createAttributionService(prisma: CampaignPrisma) {
  // Historical corrections could spoof source or overwrite an automatic row.
  // Only the transaction that consumed deal.won records this conversion receipt.
  async function verified(tenantId: string, campaignId: string) {
    const where = { tenantId, campaignId };
    const [rows, receipts] = await Promise.all([
      prisma.campaignAttribution.findMany({ where, orderBy: { attributedAt: 'desc' } }),
      prisma.campaignEvent.findMany({ where: { ...where, type: 'converted' }, select: { id: true, data: true } }),
    ]);
    const proof = new Map(receipts.map(event => [event.id, event.data]));
    return rows.flatMap(row => {
      const key = createHash('sha256').update(JSON.stringify([tenantId, 'won', row.dealId])).digest('hex');
      const data = proof.get(key) as { dealId?: string; amount?: string; currency?: string } | undefined;
      if (!data || data.dealId !== row.dealId || !data.currency || !/^[A-Z]{3}$/.test(data.currency) ||
        !data.amount || !/^\d+(\.\d+)?$/.test(data.amount)) return [];
      return [{ ...row, amount: data.amount, currency: data.currency, source: 'deal.won' }];
    });
  }
  return {
    async record(tenantId: string, input: AttributionInput) {
      const amount = Number(input.amount);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new BusinessRuleError('Attributed amount must be a number of zero or more');
      }
      const campaign = await prisma.campaign.findFirst({ where: { tenantId, id: input.campaignId, deletedAt: null } });
      if (!campaign) throw new NotFoundError('Campaign');

      throw new BusinessRuleError('Manual revenue credits are disabled. Only verified won deals are counted.');
    },

    async list(tenantId: string, campaignId: string, page: number, limit: number) {
      const rows = await verified(tenantId, campaignId);
      const total = rows.length;
      return { items: rows.slice((page - 1) * limit, page * limit), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
    },

    /** The number a campaign carries: deals won, revenue, and how many members converted. */
    async summary(tenantId: string, campaignId: string) {
      const campaign = await prisma.campaign.findFirst({ where: { tenantId, id: campaignId, deletedAt: null } });
      if (!campaign) throw new NotFoundError('Campaign');

      const [rows, memberCount, convertedCount] = await Promise.all([
        verified(tenantId, campaignId),
        prisma.campaignMember.count({ where: { tenantId, campaignId } }),
        prisma.campaignMember.count({ where: { tenantId, campaignId, status: 'CONVERTED' } }),
      ]);

      const revenue = rows.reduce((sum, row) => sum + Number(row.amount), 0);
      const deals = rows.length;
      return {
        campaignId,
        campaignName: campaign.name,
        deals,
        revenue: Math.round(revenue * 1000000) / 1000000,
        currency: new Set(rows.map(r => r.currency)).size > 1 ? 'MIXED' : rows[0]?.currency ?? 'USD',
        averageDeal: deals === 0 ? 0 : Math.round((revenue / deals) * 1000000) / 1000000,
        members: memberCount,
        convertedMembers: convertedCount,
        conversionRate: memberCount === 0 ? 0 : Math.round((convertedCount / memberCount) * 10000) / 100,
        attributedDeals: rows.slice(0, 50).map((row) => ({
          dealId: row.dealId,
          amount: Number(row.amount),
          currency: row.currency,
          contactId: row.contactId,
          at: row.attributedAt,
        })),
      };
    },

    /** Every campaign's number in one read, for the attribution screen. */
    async summaryAll(tenantId: string, limit = 50) {
      const campaigns = await prisma.campaign.findMany({
        where: { tenantId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
        take: limit,
      });
      const out = [];
      for (const campaign of campaigns) {
        const rows = await verified(tenantId, campaign.id);
        const revenue = rows.reduce((sum, row) => sum + Number(row.amount), 0);
        out.push({
          campaignId: campaign.id,
          campaignName: campaign.name,
          status: campaign.status,
          deals: rows.length,
          revenue: Math.round(revenue * 1000000) / 1000000,
          currency: new Set(rows.map(r => r.currency)).size > 1 ? 'MIXED' : rows[0]?.currency ?? 'USD',
        });
      }
      return out.sort((a, b) => b.revenue - a.revenue);
    },
  };
}
