import { z } from 'zod';
import { Prisma } from '../../../../node_modules/.prisma/chatbot-client/index.js';

const amount = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);
const reviewerId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const policySchema = z.object({
  autonomyLevel: z.enum(['DRAFT_ONLY', 'PROPOSE_APPROVE', 'AUTO_BOUNDED']),
  vpcOnlyAi: z.boolean().default(true),
  piiRedaction: z.boolean().default(true),
  maxAutoAmount: amount.nullish(),
  allowedActions: z.array(z.string().min(1).max(80)).max(1).default([]),
  reviewerId: reviewerId.nullish(),
  currency: z.enum(['SAR', 'AED', 'EGP', 'USD', 'EUR', 'GBP']).nullish(),
}).refine(row => row.autonomyLevel !== 'AUTO_BOUNDED' ||
  Boolean(row.currency && row.maxAutoAmount && row.allowedActions.length && row.reviewerId),
  'Select an action, currency, amount limit and reviewer.');

export function checkBounds(policy: { allowedActions: string[]; maxAutoAmount: string | null;
  currency: string | null; reviewerId: string | null }, action: string, currency: unknown, value: unknown) {
  if (!policy.reviewerId || !policy.currency || !policy.maxAutoAmount ||
      !policy.allowedActions.includes(action) || policy.currency !== currency ||
      !amount.safeParse(policy.maxAutoAmount).success ||
      !['string', 'number'].includes(typeof value) || !amount.safeParse(String(value)).success) {
    return 'Manual review required. Missing or unmatched policy details.';
  }
  if (new Prisma.Decimal(String(value)).gt(policy.maxAutoAmount)) {
    return 'Manual review required. The proposal exceeds the review limit.';
  }
  return 'Within the review limit. A reviewer must still decide.';
}

export async function eligibleReviewer(tenantId: string, id: string, authorization?: string) {
  if (!authorization || !reviewerId.safeParse(id).success || !process.env.AUTH_SERVICE_URL) return false;
  const base = process.env.AUTH_SERVICE_URL.replace(/(\/api\/v1)?\/?$/, '');
  try {
    const response = await fetch(base + '/api/v1/profile/users/' + encodeURIComponent(id), {
      headers: { authorization }, signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    if (!response.ok) return false;
    const { data } = await response.json() as { data: {
      id: string; tenantId: string; isActive: boolean; userRoles: { role: { permissions: unknown } }[];
    }};
    return data.id === id && data.tenantId === tenantId && data.isActive === true &&
      data.userRoles.some(({ role }) => Array.isArray(role.permissions) &&
        role.permissions.some(p => ['*','settings:*','settings:update'].includes(p)));
  } catch {
    return false;
  }
}
