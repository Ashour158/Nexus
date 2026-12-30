import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import {
  CreateCodingRuleSchema,
  IdParamSchema,
  UpdateCodingRuleSchema,
  PreviewCodingRuleSchema,
  AllocateCodeSchema,
} from '@nexus/validation';
import { runInTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';
import type { MetadataPrisma } from '../prisma.js';
import { createCodingService, validNumberingFormat, type AllocationContext } from '../services/coding.service.js';

export async function registerCodingRoutes(
  app: FastifyInstance,
  prisma: MetadataPrisma
): Promise<void> {
  const service = createCodingService(prisma);

  await app.register(
    async (r) => {
      const entity = z.string().regex(/^[A-Z][A-Z0-9_]{0,39}$/);
      const key = z.string().min(1).max(160).regex(/^[a-zA-Z0-9_-]+$/);
      r.post('/internal/codes/:entityType/reconcile', async (request, reply) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) return reply.code(401).send({success:false});
        const params = z.object({entityType:entity}).safeParse(request.params);
        const body = z.object({
          tenantId:key,
          inspectAccountCodes:z.literal(true).optional(),
          inspectFilings:z.literal(true).optional(),
          records:z.array(z.object({entityId:key, sourceCode:z.string().max(200).nullish()}).strict()).min(1).max(50),
        }).strict().safeParse(request.body);
        if (!params.success || !body.success || body.data.tenantId !== request.headers['x-tenant-id']) {
          return reply.code(400).send({success:false});
        }
        const { tenantId, records } = body.data;
        const { entityType } = params.data;
        const ids = new Set(records.map(row => row.entityId));
        if (ids.size !== records.length || (body.data.inspectFilings && body.data.inspectAccountCodes)) {
          return reply.code(400).send({success:false});
        }
        // A read-only review includes archived allocations and source-number
        // differences. Never silently adopt a new legal number on replay.
        if (body.data.inspectFilings) {
          const registered = await runInTenantScope({tenantId}, () => prisma.codingAllocationLog.findMany({
            where:{tenantId,entityType,registrationKey:{in:[...ids]}},
            select:{registrationKey:true,entityId:true,code:true,sourceCode:true,archivedAt:true},
          }));
          const byKey = new Map(registered.map(row => [row.registrationKey,row]));
          const entries = records.map(({entityId,sourceCode}) => {
            const row = byKey.get(entityId);
            const status = !row ? 'missing'
              : row.entityId !== entityId ? 'conflict'
              : row.archivedAt ? 'archived'
              : entityType === 'ACCOUNT' && !sourceCode ? 'uncoded'
              : entityType === 'ACCOUNT'
                ? sourceCode === row.code && (!row.sourceCode || sourceCode === row.sourceCode) ? 'matched' : 'changed'
                : (sourceCode || null) === row.sourceCode ? 'matched' : 'changed';
            return {entityId, code:row?.entityId === entityId ? row.code : null, status};
          });
          return reply.header('Cache-Control','no-store').send({success:true,data:{entries}});
        }
        // An account recovery preview must not allocate or restore references.
        if (body.data.inspectAccountCodes) {
          if (entityType !== 'ACCOUNT') return reply.code(400).send({success:false});
          const entries = await runInTenantScope({tenantId}, () => prisma.codingAllocationLog.findMany({
            where:{tenantId,entityType,registrationKey:{in:[...ids]},archivedAt:null},
            select:{registrationKey:true,entityId:true,code:true,sourceCode:true},
          }));
          return reply.send({success:true,data:{entries:entries.filter(item =>
            item.registrationKey === item.entityId && (!item.sourceCode || item.sourceCode === item.code))
            .map(({entityId, code}) => ({entityId, code}))}});
        }
        await runInTenantScope({ tenantId }, async () => {
          const registered = await prisma.codingAllocationLog.findMany({
            where:{tenantId, entityType, registrationKey:{in:[...ids]}}, select:{registrationKey:true},
          });
          // Include archived allocations. A recovery pass must never restore them.
          for (const row of registered) if (row.registrationKey) ids.delete(row.registrationKey);
          for (const row of records) if (ids.has(row.entityId)) {
            await service.registerRecord(tenantId, entityType, row.entityId, 'system-reconciliation', row.sourceCode ?? undefined);
          }
        });
        return reply.send({ success:true, data:{checked:records.length} });
      });
      r.post('/internal/codes/:entityType/register', async (request, reply) => {
        if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Service token required' } });
        }
        const params = z.object({ entityType: entity }).safeParse(request.params);
        const body = z.object({ tenantId: key, entityId: key, actorId: key,
          sourceCode: z.string().max(200).nullish() }).strict().safeParse(request.body);
        if (!params.success || !body.success || body.data.tenantId !== request.headers['x-tenant-id']) {
          throw new ValidationError('Invalid registration or tenant scope');
        }
        const { tenantId, entityId, actorId, sourceCode } = body.data;
        const row = await runInTenantScope({ tenantId }, () => service.registerRecord(
          tenantId, params.data.entityType, entityId, actorId, sourceCode ?? undefined));
        return reply.send({ success: true, data: { code: row.code, id: row.id } });
      });

      r.get('/coding-rules/register/records', {
        preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE),
      }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const query = z.object({ entityType: entity, archived: z.enum(['true','false']),
          page: z.coerce.number().int().min(1).max(100000), search: z.string().max(100).optional() }).safeParse(request.query);
        if (!query.success) throw new ValidationError('Invalid register filter');
        const { entityType, archived, page, search } = query.data;
        const rows = await prisma.codingAllocationLog.findMany({
          where: { tenantId: jwt.tenantId, entityType, registrationKey: { not: null },
            archivedAt: archived === 'true' ? { not: null } : null,
            ...(search ? { OR: [{ code: { contains: search } }, { sourceCode: { contains: search } }, { entityId: search }] } : {}),
          },
          orderBy: [{ allocatedAt: 'desc' }, { id: 'desc' }], skip: (page-1)*25, take: 26,
          select: { id: true, entityId: true, code: true, sourceCode: true, allocatedAt: true, archivedAt: true, restoredAt: true },
        });
        return reply.header('Cache-Control','no-store').send({ success: true, data: { rows: rows.slice(0,25), more: rows.length > 25 } });
      });

      r.patch('/coding-rules/register/records/:id', {
        preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE),
      }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        if (!jwt.roles?.includes('SUPER_ADMIN')) {
          return reply.code(403).send({success:false,error:{
            code:'FORBIDDEN', message:'Only a Super Admin can archive or restore a filing reference.',
          }});
        }
        const { id } = IdParamSchema.parse(request.params);
        const body = z.object({ archive: z.boolean() }).strict().safeParse(request.body);
        if (!body.success) throw new ValidationError('Select archive or restore');
        const { archive } = body.data;
        const result = await prisma.codingAllocationLog.updateMany({
          where: { id, tenantId: jwt.tenantId, registrationKey: { not: null },
            archivedAt: archive ? null : { not: null } },
          data: archive ? { archivedAt: new Date(), archivedBy: jwt.sub } :
            { archivedAt: null, restoredAt: new Date(), restoredBy: jwt.sub },
        });
        if (!result.count) return reply.code(409).send({ success: false, error: { code: 'RECORD_CHANGED', message: 'Refresh the register' } });
        return reply.send({ success: true, data: { id, archived: archive } });
      });

      // Public admin routes
      r.get(
        '/coding-rules',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { entityType } = request.query as { entityType?: string };
          const rows = await service.listCodingRules(jwt.tenantId, entityType);
          return reply.send({ success: true, data: rows });
        }
      );

      r.post(
        '/coding-rules',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          if (!(request.user as JwtPayload).roles?.includes('SUPER_ADMIN')) {
            return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'Only a Super Admin can change numbering rules.' } });
          }
          const parsed = CreateCodingRuleSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          if ((parsed.data.nextSequence ?? 1) > 999999999) throw new ValidationError('Choose a starting number up to 999999999');
          const jwt = request.user as JwtPayload;
          if (!validNumberingFormat(parsed.data)) throw new ValidationError('Choose a sequence and include the reset date in the reference format.');
          const row = await service.createCodingRule(jwt.tenantId, parsed.data);
          return reply.code(201).send({ success: true, data: row });
        }
      );

      r.get(
        '/coding-rules/:id',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const row = await service.getCodingRule(jwt.tenantId, id);
          if (!row) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Coding rule not found' } });
          return reply.send({ success: true, data: row });
        }
      );

      r.patch(
        '/coding-rules/:id',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          if (!(request.user as JwtPayload).roles?.includes('SUPER_ADMIN')) {
            return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'Only a Super Admin can change numbering rules.' } });
          }
          const { id } = IdParamSchema.parse(request.params);
          const parsed = UpdateCodingRuleSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          if ((parsed.data.nextSequence ?? 1) > 999999999) throw new ValidationError('Choose a starting number up to 999999999');
          const jwt = request.user as JwtPayload;
          const original = await service.getCodingRule(jwt.tenantId, id);
          if (!original) return reply.code(404).send({success:false,error:{code:'NOT_FOUND',message:'Coding rule not found'}});
          const updated = {...original,...parsed.data};
          if (updated.isActive && !validNumberingFormat(updated)) throw new ValidationError('Choose a sequence and include the reset date in the reference format.');
          const row = await service.updateCodingRule(jwt.tenantId, id, parsed.data);
          return reply.send({ success: true, data: row });
        }
      );

      r.post(
        '/coding-rules/:id/preview',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = PreviewCodingRuleSchema.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const rule = await service.getCodingRule(jwt.tenantId, id);
          if (!rule) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Coding rule not found' } });
          const sampleCode = await service.previewCode(rule, {
            tenantId: jwt.tenantId,
            ...parsed.data.sampleInputs,
          } as AllocationContext);
          return reply.send({ success: true, data: { previewCode: sampleCode } });
        }
      );

      r.post(
        '/coding-rules/:id/activate',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          if (!(request.user as JwtPayload).roles?.includes('SUPER_ADMIN')) {
            return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'Only a Super Admin can change numbering rules.' } });
          }
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const original = await service.getCodingRule(jwt.tenantId, id);
          if (!original) return reply.code(404).send({success:false,error:{code:'NOT_FOUND',message:'Coding rule not found'}});
          if (!validNumberingFormat(original)) throw new ValidationError('Choose a sequence and include the reset date in the reference format.');
          const row = await service.activateCodingRule(jwt.tenantId, id);
          return reply.send({ success: true, data: row });
        }
      );

      // Internal allocation endpoint (service-to-service, no end-user JWT).
      //
      // Two things this route did not do, and the second was hiding the first:
      //
      //   1. It did not check the internal service token. /api/v1/internal/codes is
      //      listed in isPublicRoute (packages/service-utils/src/server.ts), so the
      //      JWT is skipped, and isInternalServiceRoute only sets the tenant header
      //      when the token matches - a caller without one fell through to the
      //      public branch and was served. Any client that could reach the service
      //      could allocate a code inside any tenant it named in the body.
      //   2. It did not bind the tenant scope, so once the client became the
      //      tenant-scoped one every call threw "ran with no tenant in scope". That
      //      throw was masking the missing auth check rather than protecting
      //      anything: it is a 500 on a route that should have been a 401.
      r.post(
        '/internal/codes/:entityType/allocate',
        async (request, reply) => {
          if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
            return reply.code(401).send({
              success: false,
              error: { code: 'UNAUTHORIZED', message: 'Internal service token required' },
            });
          }
          const { entityType } = request.params as { entityType: string };
          // Imported staff identifiers use the same bounded keys as the register.
          const parsed = AllocateCodeSchema.extend({ ownerId: key.optional() }).safeParse(request.body);
          if (parsed.success && parsed.data.tenantId !== request.headers['x-tenant-id']) {
            throw new ValidationError('Invalid allocation tenant scope');
          }
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());

          try {
            const result = await runInTenantScope({ tenantId: parsed.data.tenantId }, () =>
              service.allocateCode(parsed.data.tenantId, entityType, parsed.data)
            );
            return reply.send({ success: true, data: result });
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : 'Allocation failed';
            if (message.startsWith('NO_CODING_RULE')) {
              return reply.code(404).send({ success: false, error: { code: 'NO_CODING_RULE', message } });
            }
            if (message.startsWith('CODE_CONFLICT')) {
              return reply.code(409).send({ success: false, error: { code: 'CODE_CONFLICT', message } });
            }
            return reply.code(400).send({ success: false, error: { code: 'ALLOCATION_FAILED', message } });
          }
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
