import { createHash } from 'node:crypto';
import { BusinessRuleError, NotFoundError } from '@nexus/service-utils';
import type { CampaignPrisma } from '../prisma.js';
import { allocate, totals, type AttributionModel } from './attribution-allocation.js';
import { expenses, performance, postExpense } from './spend.js';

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
 * times the event arrives. Alternate models are read-only projections of the
 * receipt. Never mutate the underlying last-touch credit or conversion counts.
 */
export function createAttributionService(prisma: CampaignPrisma) {
  // Historical corrections could spoof source or overwrite an automatic row.
  // Only the transaction that consumed deal.won records this conversion receipt.
  async function verified(tenantId: string, model: AttributionModel, campaignId?: string) {
    const where = campaignId && model === 'last' ? { tenantId, campaignId } : { tenantId };
    const [rows, receipts] = await Promise.all([
      prisma.campaignAttribution.findMany({ where, orderBy: { attributedAt: 'desc' } }),
      prisma.campaignEvent.findMany({ where: { ...where, type: 'converted' }, select: { id: true, data: true, campaignId: true } }),
    ]);
    const proof = new Map(receipts.map(event => [event.id, event]));
    let excluded = 0;
    const credits = rows.flatMap(row => {
      const key = createHash('sha256').update(JSON.stringify([tenantId, 'won', row.dealId])).digest('hex');
      const receipt = proof.get(key);
      if (!receipt || receipt.campaignId !== row.campaignId) return [];
      const data = receipt.data as { dealId?: string; amount?: string; currency?: string; touchCampaigns?: unknown } | null;
      if (!data || data.dealId !== row.dealId || typeof data.currency !== 'string' || !/^[A-Z]{3}$/.test(data.currency) ||
        typeof data.amount !== 'string' || !/^\d+(\.\d+)?$/.test(data.amount)) return [];
      const currency = data.currency;
      const parts = allocate(model, row.campaignId, data.touchCampaigns, data.amount, currency);
      if (!parts.length) excluded++;
      return parts.filter(part => !campaignId || part.campaignId === campaignId).map(part => ({
        ...row, ...part, currency, source: 'deal.won', model,
        contactId: model === 'last' ? row.contactId : null,
      }));
    });
    return { credits, excluded };
  }
  return {
    postExpense: (tenantId:string, campaignId:string, actor:string, input:Parameters<typeof postExpense>[4]) =>
      postExpense(prisma, tenantId, campaignId, actor, input),
    async record(tenantId: string, input: AttributionInput) {
      const amount = Number(input.amount);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new BusinessRuleError('Attributed amount must be a number of zero or more');
      }
      const campaign = await prisma.campaign.findFirst({ where: { tenantId, id: input.campaignId, deletedAt: null } });
      if (!campaign) throw new NotFoundError('Campaign');

      throw new BusinessRuleError('Manual revenue credits are disabled. Only verified won deals are counted.');
    },

    async list(tenantId: string, campaignId: string, page: number, limit: number, model: AttributionModel = 'last') {
      const campaign = await prisma.campaign.findFirst({ where: { tenantId, id: campaignId, deletedAt: null } });
      if (!campaign) throw new NotFoundError('Campaign');
      const { credits: rows } = await verified(tenantId, model, campaignId);
      const total = rows.length;
      return { items: rows.slice((page - 1) * limit, page * limit), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
    },

    /** The number a campaign carries: deals won, revenue, and how many members converted. */
    async summary(tenantId: string, campaignId: string, model: AttributionModel = 'last') {
      const campaign = await prisma.campaign.findFirst({ where: { tenantId, id: campaignId, deletedAt: null } });
      if (!campaign) throw new NotFoundError('Campaign');

      const [{ credits: rows, excluded }, memberCount, convertedCount, ledger] = await Promise.all([
        verified(tenantId, model, campaignId),
        prisma.campaignMember.count({ where: { tenantId, campaignId } }),
        prisma.campaignMember.count({ where: { tenantId, campaignId, status: 'CONVERTED' } }),
        expenses(prisma, tenantId, campaignId),
      ]);

      const money = totals(rows);
      const deals = rows.length;
      return {
        campaignId,
        campaignName: campaign.name,
        deals,
        model,
        ...money,
        expenses: ledger.get(campaignId) ?? [],
        returns: performance(money.byCurrency, ledger.get(campaignId) ?? [], excluded > 0),
        averageDeal: money.revenue === null ? null : deals === 0 ? 0 : Math.round((money.revenue / deals) * 1000000) / 1000000,
        members: memberCount,
        convertedMembers: convertedCount,
        conversionRate: memberCount === 0 ? 0 : Math.round((convertedCount / memberCount) * 10000) / 100,
        attributedDeals: rows.slice(0, 50).map((row) => ({
          dealId: row.dealId,
          amount: Number(row.amount),
          amountExact: row.amount,
          currency: row.currency,
          contactId: row.contactId,
          at: row.attributedAt,
        })),
      };
    },

    /** Every campaign's number in one read, for the attribution screen. */
    async summaryAll(tenantId: string, model: AttributionModel = 'last') {
      const campaigns = await prisma.campaign.findMany({
        where: { tenantId, deletedAt: null },
        orderBy: { createdAt: 'desc' },
      });
      const [{ credits, excluded }, ledger] = await Promise.all([verified(tenantId, model), expenses(prisma, tenantId)]);
      const grouped = new Map<string, typeof credits>();
      for (const row of credits) {
        const group = grouped.get(row.campaignId) ?? [];
        group.push(row);
        grouped.set(row.campaignId, group);
      }
      const visible = new Set(campaigns.map(c => c.id));
      const visibleCredits = credits.filter(c => visible.has(c.campaignId));
      const portfolio = {
        deals: new Set(visibleCredits.map(c => c.dealId)).size,
        byCurrency: totals(visibleCredits).byCurrency,
        excluded,
      };
      const out = [];
      for (const campaign of campaigns) {
        const rows = grouped.get(campaign.id) ?? [];
        const money = totals(rows);
        out.push({
          campaignId: campaign.id,
          campaignName: campaign.name,
          status: campaign.status,
          deals: rows.length,
          model,
          ...money,
          returns: performance(money.byCurrency, ledger.get(campaign.id) ?? [], excluded > 0),
        });
      }
      out.sort((a, b) => a.currency.localeCompare(b.currency) || (b.revenue ?? 0) - (a.revenue ?? 0));
      return { rows: out, portfolio };
    },
  };
}
