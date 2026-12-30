import { guardOrderRecord, orderOwners } from '../lib/order-access.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import { z } from 'zod';
import type { FinancePrisma } from '../prisma.js';
import { createContractsService } from '../services/contracts.service.js';
import { scheduleBody } from '../lib/settlement-engine.js';
import { createSchedule, readSchedule, reviseQuoteSchedule, runDueMilestones } from '../services/payment-schedules.service.js';
import { amendmentBody, coTermSubscription, generateRenewal, saveRenewalTerms, termsBody } from '../services/renewal-quotes.service.js';

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ValidationError('Invalid settlement input', parsed.error.flatten());
  return parsed.data;
}

function caller(req: FastifyRequest) {
  const actor = req.user as JwtPayload;
  const { id } = parse(z.object({ id: z.string().min(1).max(128) }), req.params);
  return { tenantId: actor.tenantId, actorId: actor.sub, id };
}

export async function registerScheduleRoutes(app: FastifyInstance, db: FinancePrisma) {
  await app.register(async r => {
    const get = (source: 'quote' | 'order') => async (req: FastifyRequest) => {
      const { tenantId, id } = caller(req);
      await guardOrderRecord(db, req.user as JwtPayload, id, PERMISSIONS.QUOTES.READ, source);
      return { success: true, data: await readSchedule(db, tenantId, source, id) };
    };
    const create = (source: 'quote' | 'order') => async (req: FastifyRequest) => {
      const { tenantId, id, actorId } = caller(req);
      const input = parse(scheduleBody, req.body);
      const owners = await orderOwners(req.user as JwtPayload, PERMISSIONS.QUOTES.UPDATE);
      return { success: true, data: await createSchedule(db, tenantId, actorId, source, id, input, owners) };
    };
    const read = { preHandler: requirePermission(PERMISSIONS.QUOTES.READ) };
    const write = { preHandler: requirePermission(PERMISSIONS.QUOTES.UPDATE) };
    r.get('/quotes/:id/payment-schedule', read, get('quote'));
    r.get('/orders/:id/payment-schedule', read, get('order'));
    r.post('/quotes/:id/payment-schedule', write, create('quote'));
    r.patch('/quotes/:id/payment-schedule', {
      preHandler: [read.preHandler, write.preHandler],
    }, async req => {
      const { tenantId, id, actorId } = caller(req);
      const input = parse(scheduleBody.extend({
        scheduleId: z.string().min(1).max(128), expectedVersion: z.number().int().positive(),
      }).strict(), req.body);
      const owners = await orderOwners(req.user as JwtPayload, PERMISSIONS.QUOTES.UPDATE);
      return { success: true, data: await reviseQuoteSchedule(db, tenantId, actorId, id, owners, input) };
    });
    r.post('/orders/:id/payment-schedule', write, create('order'));
    r.post('/orders/:id/payment-schedule/run', { preHandler: requirePermission(PERMISSIONS.INVOICES.CREATE) }, async req => {
      const { tenantId, id, actorId } = caller(req);
      await guardOrderRecord(db, req.user as JwtPayload, id, PERMISSIONS.INVOICES.CREATE);
      return { success: true, data: await runDueMilestones(db, tenantId, id, actorId) };
    });

    const manage = { preHandler: requirePermission(PERMISSIONS.CONTRACTS.UPDATE) };
    r.post('/contracts/:id/renewal-handoff', {
      preHandler: [manage.preHandler, requirePermission(PERMISSIONS.CONTRACTS.CREATE),
        requirePermission(PERMISSIONS.CONTRACTS.READ), requirePermission(PERMISSIONS.QUOTES.READ)],
    }, async req => {
      const { tenantId, id, actorId } = caller(req);
      const { quoteId, expectedVersion } = parse(z.object({
        quoteId: z.string().cuid(), expectedVersion: z.number().int().positive(),
      }).strict(), req.body);
      const owners = await orderOwners(req.user as JwtPayload, [
        PERMISSIONS.CONTRACTS.READ, PERMISSIONS.CONTRACTS.CREATE, PERMISSIONS.CONTRACTS.UPDATE, PERMISSIONS.QUOTES.READ,
      ]);
      const data = await createContractsService(db).prepareNextContract(tenantId, actorId, id, quoteId, expectedVersion, owners);
      return { success: true, data };
    });
    r.patch('/contracts/:id/renewal-terms', manage, async req => {
      const { tenantId, id, actorId } = caller(req);
      return { success: true, data: await saveRenewalTerms(db, tenantId, actorId, id, parse(termsBody, req.body), req.headers.authorization) };
    });
    r.post('/contracts/:id/co-term', manage, async req => {
      const { tenantId, id, actorId } = caller(req);
      return { success: true, data: await coTermSubscription(db, tenantId, actorId, id, parse(amendmentBody, req.body)) };
    });
    r.post('/contracts/:id/renewal-quote', {
      preHandler: [requirePermission(PERMISSIONS.CONTRACTS.UPDATE), requirePermission(PERMISSIONS.QUOTES.CREATE)],
    }, async req => {
      const { tenantId, id, actorId } = caller(req);
      return { success: true, data: await generateRenewal(db, tenantId, actorId, id, new Date(),
        await orderOwners(req.user as JwtPayload, PERMISSIONS.QUOTES.CREATE)) };
    });
  }, { prefix: '/api/v1' });
}
