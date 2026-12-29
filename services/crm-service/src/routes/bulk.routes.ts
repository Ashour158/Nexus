import { verifyContactOwner } from '../lib/contact-owner.js';
import { eligibleLeadOwner } from '../lib/lead-assignee.js';
import { fileRecycleItem } from '../lib/internal-services.js';
import type { FastifyInstance } from 'fastify';
import type { NexusProducer } from '@nexus/kafka';
import { PERMISSIONS, checkPermission } from '@nexus/service-utils';
import { DomainError, type EngineContext } from '@nexus/domain-core';
import { z } from 'zod';
import type { CrmPrisma } from '../prisma.js';
import { createAccountsService } from '../services/accounts.service.js';
import { createContactsService } from '../services/contacts.service.js';
import { createDealsService } from '../services/deals.service.js';
import { createLeadsService } from '../services/leads.service.js';
import { createBulkRecordsUseCase } from '../use-cases/bulk-records.use-case.js';

const ENTITY_PERMISSIONS: Record<string, { update: string; delete: string }> = {
  contact: { update: PERMISSIONS.CONTACTS.UPDATE, delete: PERMISSIONS.CONTACTS.DELETE },
  deal: { update: PERMISSIONS.DEALS.UPDATE, delete: PERMISSIONS.DEALS.DELETE },
  lead: { update: PERMISSIONS.LEADS.UPDATE, delete: PERMISSIONS.LEADS.DELETE },
  account: { update: PERMISSIONS.ACCOUNTS.UPDATE, delete: PERMISSIONS.ACCOUNTS.DELETE },
};

const EntityTypeSchema = z.enum(['contact', 'deal', 'lead', 'account']);

const BulkUpdateSchema = z.object({
  entityType: EntityTypeSchema,
  ids: z.array(z.string().min(1)).min(1).max(1000),
  updates: z.record(z.string(), z.unknown()).refine((v) => Object.keys(v).length > 0, { message: 'updates must not be empty' }),
});

const BulkDeleteSchema = z.object({
  entityType: EntityTypeSchema,
  ids: z.array(z.string().min(1)).min(1).max(500),
  hard: z.boolean().optional().default(false),
});

const BulkTagSchema = z.object({
  entityType: EntityTypeSchema,
  ids: z.array(z.string().min(1)).min(1).max(500),
  addTags: z.array(z.string().trim().min(1).max(100)).max(50).optional().default([]),
  removeTags: z.array(z.string().trim().min(1).max(100)).max(50).optional().default([]),
});

const BulkReassignSchema = z.object({
  entityType: z.enum(['contact', 'deal', 'lead', 'account', 'all']),
  ids: z.array(z.string().min(1)).min(1).max(1000).optional(),
  toUserId: z.string().min(1),
  fromUserId: z.string().min(1).optional(),
}).refine(value => Boolean(value.ids) !== Boolean(value.fromUserId), 'Provide either ids or fromUserId.');

export async function registerBulkRoutes(
  app: FastifyInstance,
  prisma: CrmPrisma,
  producer: NexusProducer
): Promise<void> {
  const accounts = createAccountsService(prisma, producer);
  const contacts = createContactsService(prisma, producer);
  const deals = createDealsService(prisma, producer);
  const leads = createLeadsService(prisma, producer);

  // The bin is only an index. Restore always goes through the owning service.
  async function file(module: 'contact'|'account'|'deal', tenantId:string, id:string, deletedBy?:string) {
    if (!deletedBy) throw new Error('Archive actor required');
    const where = { tenantId,id,deletedAt:null };
    const snapshot = module==='contact'
      ? await prisma.contact.findFirst({where,select:{id:true,firstName:true,lastName:true}})
      : module==='deal' ? await prisma.deal.findFirst({where,select:{id:true,name:true}})
        : await prisma.account.findFirst({where,select:{id:true,name:true}});
    if (!snapshot) throw new Error('Record unavailable');
    await fileRecycleItem({tenantId,module:module+'s',recordId:id,recordSnapshot:snapshot,deletedBy});
  }

  const bulkUseCase = createBulkRecordsUseCase({
    services: {
      contact: {
        update: (tenantId, id, updates, userId) => contacts.updateContact(tenantId, id, updates as any, userId),
        archive: async (tenantId, id, deletedBy, deletedByName) => {
          await file('contact',tenantId,id,deletedBy);
          return contacts.deleteContact(tenantId, id, deletedBy, deletedByName);
        },
      },
      deal: {
        update: (tenantId, id, updates, userId) => deals.updateDeal(tenantId, id, updates as any, userId ? { userId } : undefined),
        archive: async (tenantId, id, deletedBy, deletedByName) => {
          await file('deal',tenantId,id,deletedBy);
          return deals.deleteDeal(tenantId, id, deletedBy, deletedByName);
        },
      },
      lead: {
        update: (tenantId, id, updates, userId) => leads.updateLead(tenantId, id, updates as any, userId),
        archive: (tenantId, id, deletedBy, deletedByName) => leads.deleteLead(tenantId, id, deletedBy, deletedByName),
      },
      account: {
        update: (tenantId, id, updates, userId) => accounts.updateAccount(tenantId, id, updates as any, userId),
        archive: async (tenantId, id, deletedBy, deletedByName) => {
          await file('account',tenantId,id,deletedBy);
          return accounts.deleteAccount(tenantId, id, deletedBy, deletedByName);
        },
      },
    },
    prisma,
    producer,
  });

  function engineContextFromJwt(req: { id: string }, jwt: { tenantId: string; sub: string; email?: string; roles?: string[]; permissions?: string[] }): EngineContext {
    return {
      audit: {
        actor: {
          userId: jwt.sub,
          tenantId: jwt.tenantId,
          email: jwt.email,
          roles: jwt.roles ?? [],
          permissions: jwt.permissions ?? [],
        },
        requestId: req.id,
        correlationId: req.id,
        source: 'api',
      },
      now: new Date(),
    };
  }

  function sendDomainError(reply: { code: (statusCode: number) => { send: (payload: unknown) => unknown } }, error: unknown, requestId: string) {
    if (error instanceof DomainError) {
      return reply.code(error.statusCode).send({ success: false, error: { code: error.code, message: error.message, requestId } });
    }
    throw error;
  }

  await app.register(async (r) => {
    r.addHook('preHandler', async (req, reply) => {
      if (!(req as any).user?.tenantId || !(req as any).user?.sub) return reply.code(401).send({ success: false, error: 'Unauthorized' });
    });

    r.post('/bulk/update', async (req, reply) => {
      const jwt = (req as any).user as { tenantId: string; sub: string; permissions: string[] };
      const parse = BulkUpdateSchema.safeParse(req.body);
      if (!parse.success) {
        return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: parse.error.message, requestId: req.id } });
      }
      const { entityType, ids, updates } = parse.data;

      const requiredPerm = ENTITY_PERMISSIONS[entityType]?.update;
      if (requiredPerm && !checkPermission(jwt.permissions ?? [], requiredPerm)) {
        return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: `Permission required: ${requiredPerm}`, requestId: req.id } });
      }

      try {
        const result = await bulkUseCase.bulkUpdate(engineContextFromJwt(req, jwt), { authorization: req.headers.authorization, entityType, ids, updates });
        return reply.send({ success: true, data: result });
      } catch (error) {
        return sendDomainError(reply, error, req.id);
      }
    });

    r.post('/bulk/delete', async (req, reply) => {
      const jwt = (req as any).user as { tenantId: string; sub: string; roles: string[]; permissions: string[] };
      const parse = BulkDeleteSchema.safeParse(req.body);
      if (!parse.success) {
        return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: parse.error.message, requestId: req.id } });
      }
      const { entityType, ids, hard } = parse.data;
      const requiredPerm = ENTITY_PERMISSIONS[entityType]?.delete;
      if (requiredPerm && !checkPermission(jwt.permissions ?? [], requiredPerm)) {
        return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: `Permission required: ${requiredPerm}`, requestId: req.id } });
      }
      try {
        const result = await bulkUseCase.bulkDelete(engineContextFromJwt(req, jwt), { authorization: req.headers.authorization, entityType, ids, hard });
        return reply.send({ success: true, data: result });
      } catch (error) {
        return sendDomainError(reply, error, req.id);
      }
    });

    r.post('/bulk/tag', async (req, reply) => {
      const jwt = (req as any).user as { tenantId: string; sub: string; permissions: string[] };
      const parse = BulkTagSchema.safeParse(req.body);
      if (!parse.success) {
        return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: parse.error.message, requestId: req.id } });
      }
      const { entityType, ids, addTags, removeTags } = parse.data;

      const requiredPerm = ENTITY_PERMISSIONS[entityType]?.update;
      if (requiredPerm && !checkPermission(jwt.permissions ?? [], requiredPerm)) {
        return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: `Permission required: ${requiredPerm}`, requestId: req.id } });
      }

      try {
        const result = await bulkUseCase.bulkTag(engineContextFromJwt(req, jwt), { authorization: req.headers.authorization, entityType, ids, addTags, removeTags });
        return reply.send({ success: true, data: result });
      } catch (error) {
        return sendDomainError(reply, error, req.id);
      }
    });

    r.post('/bulk/reassign', async (req, reply) => {
      const jwt = (req as any).user as { tenantId: string; roles: string[]; sub: string; permissions: string[] };
      const parse = BulkReassignSchema.safeParse(req.body);
      if (!parse.success) {
        return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: parse.error.message, requestId: req.id } });
      }
      const { entityType, ids, toUserId, fromUserId } = parse.data;

      const entities = entityType === 'all' ? ['contact', 'deal', 'lead', 'account'] : [entityType];
      for (const entity of entities) {
        const requiredPerm = ENTITY_PERMISSIONS[entity]?.update;
        if (requiredPerm && !checkPermission(jwt.permissions ?? [], requiredPerm)) {
          return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: `Permission required for ${entity}: ${requiredPerm}`, requestId: req.id } });
        }
      }

      try {
        if (entities.includes('contact')) await verifyContactOwner(jwt, req.headers.authorization, toUserId);
        if (entities.includes('deal') && !await eligibleLeadOwner(toUserId,jwt.sub,req.headers.authorization,'forDeal')) {
          return reply.code(400).send({success:false,error:'Choose an active owner with deal access.'});
        }
        const results = await bulkUseCase.bulkReassign(engineContextFromJwt(req, jwt), { authorization: req.headers.authorization, entityType, ids, toUserId, fromUserId });
        return reply.send({ success: true, data: results });
      } catch (error) {
        return sendDomainError(reply, error, req.id);
      }
    });
  }, { prefix: '/api/v1' });
}
