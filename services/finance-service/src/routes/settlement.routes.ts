import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, ValidationError, requirePermission } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';
import { createSettlementService } from '../services/settlement.service.js';
import { createWithholdingService } from '../services/withholding.service.js';

const name = z.string().trim().min(1).max(160);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const day = new Date(value);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}, 'Use a valid calendar date');
const tender = z.object({
  amount: z.string().regex(/^\d{1,16}(?:\.\d{1,2})?$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const proof = tender.extend({
  reference: name,
  attachment: z.object({
    storageKey: z.string().trim().min(1).max(500),
    fileName: z.string().trim().min(1).max(250),
    contentType: name.optional(),
    sizeBytes: z.number().int().positive().safe().optional(),
  }).strict(),
}).strict();
const cheque = tender.extend({
  bankName: name, drawerName: name, chequeNumber: name, issueDate: date, maturityDate: date,
}).strict();
const reason = z.string().trim().min(1).max(1000).optional();
const review = z.object({ decision: z.enum(['VERIFY', 'REJECT']), reason }).strict();
const transition = z.object({ status: z.enum(['DEPOSITED', 'CLEARED', 'BOUNCED', 'REPLACED']), reason }).strict();
const rule = z.object({
  legalEntityId: name.nullish(), taxClassification: name.nullish(), category: name.nullish(),
  ratePercent: z.string().regex(/^\d{1,3}(?:\.\d{1,4})?$/),
}).strict();
const id = z.object({ id: name });

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new ValidationError('Invalid settlement input', result.error.flatten());
  return result.data;
}

function context(request: FastifyRequest) {
  const { tenantId, sub } = request.user as JwtPayload;
  return { tenantId, invoiceId: parse(id, request.params).id, actorId: sub };
}

export async function registerSettlementRoutes(app: FastifyInstance, prisma: FinancePrisma) {
  const settlement = createSettlementService(prisma);
  const wht = createWithholdingService(prisma);
  await app.register(async r => {
    r.get('/invoices/:id/settlement', { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) }, async req =>
      ({ success: true, data: await settlement.detail(context(req)) }));

    r.post('/invoices/:id/proofs', { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) }, async req =>
      ({ success: true, data: await settlement.submitProof(context(req), parse(proof, req.body)) }));

    r.post('/invoices/:id/proofs/:proofId/review', { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) }, async req => {
      const { proofId } = parse(id.extend({ proofId: name }), req.params);
      const body = parse(review, req.body);
      return { success: true, data: await settlement.reviewProof(context(req), proofId, body.decision, body.reason) };
    });

    r.post('/invoices/:id/cheques', { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) }, async req =>
      ({ success: true, data: await settlement.receiveCheque(context(req), parse(cheque, req.body)) }));

    r.post('/invoices/:id/cheques/:chequeId/transition', { preHandler: requirePermission(PERMISSIONS.INVOICES.UPDATE) }, async req => {
      const { chequeId } = parse(id.extend({ chequeId: name }), req.params);
      const body = parse(transition, req.body);
      return { success: true, data: await settlement.transition(context(req), chequeId, body.status, body.reason) };
    });

    r.get('/invoices/withholding-rules', { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) }, async req =>
      ({ success: true, data: await wht.list((req.user as JwtPayload).tenantId) }));

    r.post('/invoices/withholding-rules', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async req => {
      const { tenantId, sub } = req.user as JwtPayload;
      return { success: true, data: await wht.create(tenantId, sub, parse(rule, req.body)) };
    });

    r.patch('/invoices/withholding-rules/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async req => {
      const { tenantId } = req.user as JwtPayload;
      const { active } = parse(z.object({ active: z.boolean() }).strict(), req.body);
      return { success: true, data: await wht.setActive(tenantId, parse(id, req.params).id, active) };
    });
  }, { prefix: '/api/v1' });
}
