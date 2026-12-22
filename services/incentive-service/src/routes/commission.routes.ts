import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission, requireAnyPermission, checkPermission, callInternalService } from '@nexus/service-utils';
import { payrollReview, STATEMENT_LIMIT, type createCommissionService } from '../services/commission.service.js';

type CommissionService = ReturnType<typeof createCommissionService>;

async function statementNames(tenantId: string, rows: Awaited<ReturnType<CommissionService['listStatements']>>) {
  const ids = Array.from(new Set(rows.flatMap(r => [r.ownerId, r.approvedBy, r.paidBy]).filter((id): id is string => !!id)));
  const names = new Map<string, string>();
  for (let start = 0; start < ids.length; start += 500) {
    const response = await callInternalService<{ data: { id: string; firstName: string; lastName: string }[] }>({
      service: 'auth-service', baseUrl: process.env.AUTH_SERVICE_URL ?? 'http://localhost:3000',
      method: 'POST', path: '/api/v1/internal/statement-names', tenantId, body: { ids: ids.slice(start, start + 500) },
    }).catch(() => null);
    if (!response) break;
    for (const name of response.data) names.set(name.id, [name.firstName, name.lastName].join(' ').trim());
  }
  return rows.map(row => ({ ...row, ownerName: names.get(row.ownerId), approverName: names.get(row.approvedBy ?? ''),
    confirmerName: names.get(row.paidBy ?? '') }));
}

const ruleSchema = z.object({
  appliesToRole: z.string().min(1).optional(),
  ownerId: z.string().min(1).optional(),
  productId: z.string().min(1).optional(),
  ratePercent: z.union([z.string(), z.number()]),
  tierMinAmount: z.union([z.string(), z.number()]).optional(),
  tierMaxAmount: z.union([z.string(), z.number()]).optional(),
  priority: z.number().int().optional(),
});

export async function registerCommissionRoutes(app: FastifyInstance, commission: CommissionService): Promise<void> {
  const tenantOf = (request: unknown) => (request as { user: { tenantId: string } }).user.tenantId;
  const userOf = (request: unknown) => (request as { user: { tenantId: string; sub: string; permissions?: string[] } }).user;

  // Sellers can read their own statements. The tenant-wide plan catalog and
  // its nested compensation rules belong to the management tab only.
  // ── Plans + nested rules ────────────────────────────────────────────────
  app.get(
    '/api/v1/commission/plans',
    { preHandler: requirePermission(PERMISSIONS.COMMISSION.MANAGE) },
    async (request, reply) => {
      return reply.send({ success: true, data: await commission.listPlans(tenantOf(request)) });
    },
  );

  app.get(
    '/api/v1/commission/plans/:id',
    { preHandler: requirePermission(PERMISSIONS.COMMISSION.MANAGE) },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
      const plan = await commission.getPlan(tenantOf(request), id);
      if (!plan) return reply.code(404).send({ success: false, error: 'Plan not found' });
      return reply.send({ success: true, data: plan });
    },
  );

  app.post(
    '/api/v1/commission/plans',
    { preHandler: requirePermission(PERMISSIONS.COMMISSION.MANAGE) },
    async (request, reply) => {
      const body = z
        .object({
          name: z.string().min(1),
          description: z.string().optional(),
          isActive: z.boolean().optional(),
          basis: z.enum(['REVENUE', 'MARGIN', 'CASH']).optional(),
          settlementPercent: z.number().int().min(1).max(100).optional(),
          effectiveFrom: z.string().datetime().optional(),
          effectiveTo: z.string().datetime().optional(),
          rules: z.array(ruleSchema).optional(),
        })
        .parse(request.body);
      return reply.code(201).send({ success: true, data: await commission.createPlan(tenantOf(request), body) });
    },
  );

  app.patch(
    '/api/v1/commission/plans/:id',
    { preHandler: requirePermission(PERMISSIONS.COMMISSION.MANAGE) },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
      const body = z
        .object({
          name: z.string().min(1).optional(),
          description: z.string().optional(),
          isActive: z.boolean().optional(),
          basis: z.enum(['REVENUE', 'MARGIN', 'CASH']).optional(),
          settlementPercent: z.number().int().min(1).max(100).optional(),
          effectiveFrom: z.string().datetime().nullable().optional(),
          effectiveTo: z.string().datetime().nullable().optional(),
        })
        .parse(request.body);
      const updated = await commission.updatePlan(tenantOf(request), id, body);
      if (!updated) return reply.code(404).send({ success: false, error: 'Plan not found' });
      return reply.send({ success: true, data: updated });
    },
  );

  app.delete(
    '/api/v1/commission/plans/:id',
    { preHandler: requirePermission(PERMISSIONS.COMMISSION.MANAGE) },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
      const deleted = await commission.deletePlan(tenantOf(request), id);
      if (!deleted) return reply.code(404).send({ success: false, error: 'Plan not found' });
      return reply.send({ success: true, data: deleted });
    },
  );

  app.post(
    '/api/v1/commission/plans/:id/rules',
    { preHandler: requirePermission(PERMISSIONS.COMMISSION.MANAGE) },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
      const body = ruleSchema.parse(request.body);
      const rule = await commission.addRule(tenantOf(request), id, body);
      if (!rule) return reply.code(404).send({ success: false, error: 'Plan not found' });
      return reply.code(201).send({ success: true, data: rule });
    },
  );

  app.delete(
    '/api/v1/commission/rules/:ruleId',
    { preHandler: requirePermission(PERMISSIONS.COMMISSION.MANAGE) },
    async (request, reply) => {
      const { ruleId } = z.object({ ruleId: z.string().cuid() }).parse(request.params);
      const deleted = await commission.deleteRule(tenantOf(request), ruleId);
      if (!deleted) return reply.code(404).send({ success: false, error: 'Rule not found' });
      return reply.send({ success: true, data: deleted });
    },
  );

  // ── Statements ──────────────────────────────────────────────────────────
  app.get('/api/v1/commission/payroll-reconciliation', {
    preHandler: requireAnyPermission([PERMISSIONS.COMMISSION.APPROVE, PERMISSIONS.COMMISSION.PAY]),
  }, async (request, reply) => {
    const filter = z.object({
      ownerId: z.string().min(1).optional(),
      periodMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
      status: z.enum(['PENDING', 'APPROVED', 'PAID']).optional(),
    }).parse(request.query);
    const rows = await commission.listStatements(tenantOf(request), filter);
    if (rows.length > STATEMENT_LIMIT) return reply.code(422).send({ success: false, error: 'Narrow the payroll review filters.' });
    return reply.header('Cache-Control', 'no-store').send({ success: true, data: payrollReview(rows) });
  });

  app.get(
    '/api/v1/commission/statements',
    { preHandler: requireAnyPermission([PERMISSIONS.COMMISSION.READ, PERMISSIONS.COMMISSION.DISPUTE, PERMISSIONS.COMMISSION.PAY, PERMISSIONS.COMMISSION.APPROVE]) },
    async (request, reply) => {
      const q = z
        .object({
          ownerId: z.string().optional(),
          periodMonth: z
            .string()
            .regex(/^\d{4}-\d{2}$/)
            .optional(),
          status: z.enum(['PENDING', 'APPROVED', 'PAID']).optional(),
        })
        .parse(request.query);
      const user = userOf(request);
      if (!user.sub) return reply.code(401).send({ success: false, error: 'Missing identity' });
      const canReview = [PERMISSIONS.COMMISSION.APPROVE, PERMISSIONS.COMMISSION.PAY, PERMISSIONS.COMMISSION.MANAGE]
        .some(permission => checkPermission(user.permissions ?? [], permission + ':all'));
      const data = await commission.listStatements(user.tenantId, canReview ? q : { ...q, ownerId: user.sub });
      if (data.length > STATEMENT_LIMIT) {
        return reply.code(422).send({
          success: false, error: 'More than 5000 statements match. Filter by owner, month or status before downloading.',
        });
      }
      return reply.header('Cache-Control', 'no-store').send({ success: true, data: await statementNames(user.tenantId, data) });
    },
  );

  app.post(
    '/api/v1/commission/statements/:id/reconcile',
    { preHandler: requirePermission(PERMISSIONS.COMMISSION.APPROVE) },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
      const updated = await commission.refreshStatement(tenantOf(request), id);
      if (!updated) return reply.code(404).send({ success: false, error: 'Statement not found' });
      return reply.send({ success: true, data: updated });
    },
  );

  app.post(
    '/api/v1/commission/statements/:id/approve',
    { preHandler: requirePermission(PERMISSIONS.COMMISSION.APPROVE) },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
      const user = userOf(request);
      try {
        const updated = await commission.approveStatement(user.tenantId, id, user.sub);
        if (!updated) return reply.code(404).send({ success: false, error: 'Statement not found' });
        return reply.send({ success: true, data: updated });
      } catch (err) {
        return reply.code(409).send({ success: false, error: err instanceof Error ? err.message : 'Conflict' });
      }
    },
  );

  for (const action of ['dispute', 'resolve'] as const) {
    const resolve = action === 'resolve';
    app.post('/api/v1/commission/statements/:id/' + action, {
      preHandler: requirePermission(resolve ? PERMISSIONS.COMMISSION.APPROVE : PERMISSIONS.COMMISSION.DISPUTE),
    }, async (request, reply) => {
      const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
      const body = z.object({ note: z.string().trim().min(4).max(1000) }).safeParse(request.body);
      if (!body.success) return reply.code(400).send({ success: false, error: 'A review note is required' });
      const user = userOf(request);
      try {
        const data = await commission.recordDispute(user.tenantId, id, user.sub, resolve, body.data.note);
        if (!data) return reply.code(404).send({ success: false, error: 'Statement not found' });
        return reply.send({ success: true, data });
      } catch {
        return reply.code(409).send({ success: false, error: 'Refresh the statement and retry' });
      }
    });
  }

  app.post(
    '/api/v1/commission/statements/:id/pay',
    { preHandler: requirePermission(PERMISSIONS.COMMISSION.PAY) },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
      try {
        const user = userOf(request);
        const receipt = z.object({
          reference: z.string().trim().min(1).max(120),
          currency: z.string().regex(/^[A-Z]{3}$/),
          amount: z.string().regex(/^\d{1,16}(?:\.\d{1,2})?$/),
        }).safeParse(request.body);
        if (!receipt.success) return reply.code(400).send({ success: false, error: 'Include payroll reference, amount and currency' });
        const updated = await commission.payStatement(user.tenantId, id, user.sub, receipt.data);
        if (!updated) return reply.code(404).send({ success: false, error: 'Statement not found' });
        return reply.send({ success: true, data: updated });
      } catch (err) {
        return reply.code(409).send({ success: false, error: err instanceof Error ? err.message : 'Conflict' });
      }
    },
  );
}
