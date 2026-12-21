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
  return {
    async record(tenantId: string, input: AttributionInput) {
      const amount = Number(input.amount);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new BusinessRuleError('Attributed amount must be a number of zero or more');
      }
      const campaign = await prisma.campaign.findFirst({ where: { tenantId, id: input.campaignId, deletedAt: null } });
      if (!campaign) throw new NotFoundError('Campaign');

      return prisma.campaignAttribution.upsert({
        where: { tenantId_campaignId_dealId: { tenantId, campaignId: input.campaignId, dealId: input.dealId } },
        create: {
          tenantId,
          campaignId: input.campaignId,
          dealId: input.dealId,
          contactId: input.contactId ?? null,
          amount: amount as any,
          currency: input.currency ?? 'USD',
          model: input.model ?? 'LAST_TOUCH',
          source: input.source ?? 'manual',
        },
        update: {
          amount: amount as any,
          currency: input.currency ?? 'USD',
          contactId: input.contactId ?? null,
        },
      });
    },

    async list(tenantId: string, campaignId: string, page: number, limit: number) {
      const where = { tenantId, campaignId };
      const [total, rows] = await Promise.all([
        prisma.campaignAttribution.count({ where }),
        prisma.campaignAttribution.findMany({
          where,
          orderBy: { attributedAt: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
      ]);
      return { items: rows, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
    },

    /** The number a campaign carries: deals won, revenue, and how many members converted. */
    async summary(tenantId: string, campaignId: string) {
      const campaign = await prisma.campaign.findFirst({ where: { tenantId, id: campaignId, deletedAt: null } });
      if (!campaign) throw new NotFoundError('Campaign');

      const [rows, memberCount, convertedCount] = await Promise.all([
        prisma.campaignAttribution.findMany({ where: { tenantId, campaignId } }),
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
        const rows = await prisma.campaignAttribution.findMany({ where: { tenantId, campaignId: campaign.id } });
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
