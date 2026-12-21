import { Prisma } from '../../../../node_modules/.prisma/campaign-client/index.js';
import type { CampaignPrisma } from '../prisma.js';

const STATUSES = ['PENDING', 'SENT', 'OPENED', 'CLICKED', 'BOUNCED', 'UNSUBSCRIBED', 'CONVERTED'] as const;

export function createMetricsService(prisma: CampaignPrisma) {
  return {
    async metrics(tenantId: string, campaignId: string) {
      const campaign = await prisma.campaign.findFirst({ where: { tenantId, id: campaignId, deletedAt: null } });
      if (!campaign) return null;

      const grouped = await prisma.campaignMember.groupBy({
        by: ['status'],
        where: { tenantId, campaignId },
        _count: { _all: true },
      });
      const counts: Record<string, number> = Object.fromEntries(STATUSES.map((s) => [s, 0]));
      for (const g of grouped) counts[g.status as string] = g._count._all;

      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      const base = { tenantId, campaignId, sentAt: { not: null }, bouncedAt: null };
      const [accepted, opened, clicked, bounced, unsubscribed, converted, suppressed, failed, retained, membership] = await Promise.all([
        prisma.campaignMember.count({ where: base }),
        prisma.campaignMember.count({ where: { ...base, openedAt: { not: null } } }),
        prisma.campaignMember.count({ where: { ...base, clickedAt: { not: null } } }),
        prisma.campaignMember.count({ where: { tenantId, campaignId, bouncedAt: { not: null } } }),
        prisma.campaignMember.count({ where: { tenantId, campaignId, unsubscribedAt: { not: null } } }),
        prisma.campaignMember.count({ where: { ...base, convertedAt: { not: null } } }),
        prisma.campaignEvent.count({ where: { tenantId, campaignId, type: 'delivery.suppressed' } }),
        prisma.campaignEvent.count({ where: { tenantId, campaignId, type: 'delivery.failed' } }),
        prisma.outboxMessage.count({ where: { tenantId, aggregateId: campaignId, eventType: 'campaign.send.requested' } }),
        prisma.campaignEvent.findMany({ where: { tenantId, campaignId, type: { in: ['audience.added', 'audience.removed', 'queued'] } },
          select: { type: true, data: true } }),
      ]);
      const launch = membership.find(event => event.type === 'queued')?.data as { requested?: number; excluded?: number } | undefined;
      const requested = launch?.requested ?? retained;
      const audience = {
        added: membership.filter(event => event.type === 'audience.added').reduce((sum, event) =>
          sum + Number((event.data as { added?: number })?.added ?? 0), 0),
        removed: membership.filter(event => event.type === 'audience.removed').length,
        frozen: Boolean(launch), excluded: launch?.excluded ?? 0,
      };
      const deals = await prisma.campaignEvent.findMany({
        where: { tenantId, campaignId, type: { in: ['converted', 'influenced'] } },
        select: { type: true, data: true },
      });
      const revenue = new Map<string, Prisma.Decimal>();
      let sourced = 0;
      let influenced = 0;
      let unpriced = 0;
      for (const event of deals) {
        const fact = event.data as { dealId?: string; currency?: string; amount?: string };
        if (!fact?.dealId) continue;
        if (event.type === 'influenced') { influenced++; continue; }
        sourced++;
        if (!fact.amount || !fact.currency || !/^[A-Z]{3}$/.test(fact.currency) || !/^-?\d+(\.\d+)?$/.test(fact.amount)) {
          unpriced++;
          continue;
        }
        revenue.set(fact.currency, (revenue.get(fact.currency) ?? new Prisma.Decimal(0)).plus(fact.amount));
      }
      const rate = (n: number, d: number) => d ? n / d : 0;
      return {
        campaignId, status: campaign.status, total, counts, audience,
        attribution: { sourced, influenced, unpriced, revenue: Object.fromEntries([...revenue].map(([k,v]) => [k, v.toString()])) },
        delivery: { requested, accepted, bounced, suppressed, failed },
        rates: {
          openRate: rate(opened, accepted), clickRate: rate(clicked, accepted),
          bounceRate: rate(bounced, total), unsubscribeRate: rate(unsubscribed, total),
          conversionRate: rate(converted, accepted), deliveryRate: rate(accepted, total),
        },
      };
    },
  };
}
