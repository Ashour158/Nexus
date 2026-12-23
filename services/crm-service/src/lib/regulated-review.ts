import { BusinessRuleError } from '@nexus/service-utils';
import type { CrmPrisma } from '../prisma.js';

export function regulated(pipeline: { type?: string; name?: string } | undefined) {
  // Existing installations predate the persistent type marker.
  return pipeline?.type === 'regulated' || pipeline?.name === 'Regulated sales pipeline';
}

type ReviewDeal = {
  tenantId: string; id: string; version: number; updatedAt: Date;
  ownerId: string | null; pipeline: { type: string; name: string };
};

export function reviewKey(deal: ReviewDeal) {
  return { tenantId: deal.tenantId, objectId: deal.id, objectType:'regulatedDealReview',
    fieldName: 'approval', oldValue: deal.version + '/' + deal.updatedAt.toISOString() };
}

export async function requireRegulatedReview(prisma: CrmPrisma, deal: ReviewDeal) {
  if (!regulated(deal.pipeline)) return;
  const approval = await prisma.fieldChangeLog.findFirst({
    where: reviewKey(deal), orderBy: {changedAt:'desc'}, select:{changedBy:true},
  });
  if (!approval || approval.changedBy === deal.ownerId) {
    throw new BusinessRuleError('Before closing this deal, ask an independent manager to approve its current revision with compliance evidence.');
  }
}
