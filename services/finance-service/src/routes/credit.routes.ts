import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';
import { resolveCreditHold } from '../use-cases/credit-approval.js';
import { creditProfiles } from '../use-cases/credit-profile.js';

const key = z.string().trim().min(1).max(128);
const account = z.object({ accountId: key });
const hold = z.object({ id: key });
const policy = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  creditLimit: z.string().regex(/^\d{1,18}(?:\.\d{1,3})?$/).nullable(),
  maxOverdueDays: z.number().int().min(0).max(36500).nullable(),
  holdStatus: z.enum(['ACTIVE', 'WATCH', 'BLOCKED']).optional(),
}).strict();
const filters = z.object({
  status: z.enum(['OPEN', 'RELEASED', 'APPROVED_OVERRIDE', 'REJECTED']).optional(),
  accountId: key.optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const decision = z.object({
  action: z.enum(['RELEASED', 'APPROVED_OVERRIDE', 'REJECTED']),
  reason: z.string().trim().min(1).max(1000),
  overrideUntil: z.string().datetime({ offset: true }).optional(),
}).strict();

export async function registerCreditRoutes(app: FastifyInstance, prisma: FinancePrisma) {
  const profiles = creditProfiles(prisma);
  const read = { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) };
  const manage = { preHandler: [
    requirePermission(PERMISSIONS.INVOICES.UPDATE + ':all'), requirePermission(PERMISSIONS.BILLING.CREDIT + ':all'),
  ] };
  await app.register(async r => {
    r.get('/invoices/credit/profiles/:accountId', read, async request => {
      const { tenantId } = request.user as JwtPayload;
      return { success: true, data: await profiles.get(tenantId, account.parse(request.params).accountId) };
    });
    r.put('/invoices/credit/profiles/:accountId', manage, async request => {
      const { tenantId, sub } = request.user as JwtPayload;
      const { accountId } = account.parse(request.params);
      return { success: true, data: await profiles.save(tenantId, accountId, sub, policy.parse(request.body)) };
    });
    r.get('/invoices/credit/holds', read, async request => {
      const { tenantId } = request.user as JwtPayload;
      return { success: true, data: await profiles.listHolds(tenantId, filters.parse(request.query)) };
    });
    r.post('/invoices/credit/holds/:id/resolve', manage, async request => {
      const { tenantId, sub } = request.user as JwtPayload;
      const { id } = hold.parse(request.params);
      return { success: true, data: await resolveCreditHold(prisma, tenantId, id, sub, decision.parse(request.body)) };
    });
    r.post('/invoices/credit/holds/:id/dispatch', manage, async request => {
      const { tenantId } = request.user as JwtPayload;
      return { success: true, data: await profiles.retry(tenantId, hold.parse(request.params).id) };
    });
  }, { prefix: '/api/v1' });
}
