import { z } from 'zod';
import type { FinancePrisma } from '../prisma.js';

export const policyTrigger = 'commerce_after_acceptance_v1';
export const policySchema = z.object({
  winDeal: z.boolean(), createOrder: z.boolean(), draftInvoice: z.boolean(),
}).strict();
export type CommercialPolicy = z.infer<typeof policySchema>;
export const manual: CommercialPolicy = { winDeal: false, createOrder: false, draftInvoice: false };

// Reserved deterministic identifier cannot pass the ordinary automation CRUD cuid validator.
export const policyId = (tenantId: string) => 'acceptance:' + tenantId;
export async function policyFor(prisma: FinancePrisma, tenantId: string): Promise<CommercialPolicy> {
  const row = await prisma.quoteAutomationRule?.findFirst?.({
    where: { id: policyId(tenantId), tenantId, trigger: policyTrigger, isActive: true },
    select: { actions: true },
  });
  return row ? policySchema.parse(row.actions) : manual;
}
