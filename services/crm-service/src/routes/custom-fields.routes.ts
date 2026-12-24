import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { randomUUID } from 'node:crypto';
import { isRecordField, resolveOptions } from '../lib/field-catalog.js';
import { runInTenantScope, verifyInternalServiceToken, PERMISSIONS, requirePermission, requireAnyPermission, ValidationError } from '@nexus/service-utils';
import type { CrmPrisma } from '../prisma.js';

const CreateCustomFieldSchema = z.object({
  entityType: z.string().min(1).max(40),
  name: z.string().min(1).max(120),
  apiKey: z.string().max(120).optional(),
  fieldType: z.enum(['text','textarea','string','number','currency','percent','date','datetime',
    'select','multiselect','checkbox','boolean','email','url','phone','picklist','multipicklist']),
  options: z.array(z.string().trim().min(1).max(200)).optional(),
  globalSetId: z.string().min(1).max(120).optional(),
  required: z.boolean().optional(),
  showOnCard: z.boolean().optional(),
  position: z.number().optional(),
});

/**
 * Custom field DEFINITIONS for built-in entities (account/contact/deal/lead) —
 * the low-code layer. Definitions live in crm-service's `CustomFieldDefinition`
 * table (same store the write-time validator in lib/custom-field-validation.ts
 * reads), so admin-defined fields are enforced on Account/Contact writes and
 * rendered on the record pages. Tenant is always derived from the verified JWT.
 */
export async function registerCustomFieldsRoutes(app: FastifyInstance, prisma: CrmPrisma): Promise<void> {
  const p = prisma as unknown as {
    customFieldDefinition: {
      findMany: (a: unknown) => Promise<unknown[]>;
      create: (a: unknown) => Promise<unknown>;
      updateMany: (a: unknown) => Promise<{ count: number }>;
    };
  };

  app.post('/api/v1/internal/field-keys/validate', async (request, reply) => {
    const tenantId = request.headers['x-tenant-id'];
    if (!verifyInternalServiceToken(request.headers['x-service-token']) || typeof tenantId !== 'string' || !tenantId.trim()) {
      return reply.code(403).send({ success: false });
    }
    const { entityType, apiKey } = z.object({ entityType: z.enum(['account','deal','lead','contact']), apiKey: z.string().min(1).max(120) }).parse(request.body);
    return runInTenantScope({ tenantId }, async () => {
      const valid = isRecordField(entityType, apiKey) || !!(await prisma.customFieldDefinition.findFirst({
        where: { tenantId, entityType, apiKey, isActive: true, deletedAt: null }, select: { id: true },
      }));
      return reply.send({ success: true, data: { valid } });
    });
  });

  // List definitions (optionally filtered by entityType).
  app.get(
    '/api/v1/custom-fields',
    { preHandler: async(req,reply)=>{
      const key=(req.query as {entityType?:string}).entityType;
      const scope=new Map([['deal',PERMISSIONS.DEALS.READ],['lead',PERMISSIONS.LEADS.READ],['account',PERMISSIONS.ACCOUNTS.READ],['contact',PERMISSIONS.CONTACTS.READ]]).get(key??'');
      return requireAnyPermission([PERMISSIONS.SETTINGS.READ,...(scope?[scope]:[])])(req,reply);
    } },
    async (req, reply) => {
      const jwt = (req as { user: JwtPayload }).user;
      const { entityType } = req.query as { entityType?: string };
      const data = await p.customFieldDefinition.findMany({
        where: {
          tenantId: jwt.tenantId,
          isActive: true, deletedAt:null,
          ...(entityType ? { entityType } : {}),
        },
        select:{id:true,name:true,entityType:true,apiKey:true,fieldType:true,options:true,required:true,position:true,showOnCard:true},
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
      });
      const locale = z.string().max(35).optional().parse((req.query as { locale?: string }).locale);
      if (data.length) await resolveOptions(jwt.tenantId, data as { options: unknown }[], locale);
      return reply.send({ success: true, data });
    }
  );

  // Create a definition.
  app.post(
    '/api/v1/custom-fields',
    { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
    async (req, reply) => {
      const jwt = (req as { user: JwtPayload }).user;
      const parsed = CreateCustomFieldSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new ValidationError('Invalid body', parsed.error.flatten());
      }
      const b = parsed.data;
      let apiKey = (b.apiKey || b.name)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
      if (!apiKey) apiKey = 'field_' + randomUUID().replaceAll('-', '');
      const dropdown = ['select', 'multiselect', 'picklist'].includes(b.fieldType);
      let options: unknown = b.options ?? [];
      if (b.globalSetId && dropdown) {
        const definition = { options: { globalSetId: b.globalSetId } as unknown };
        await resolveOptions(jwt.tenantId, [definition]);
        options = { globalSetId: b.globalSetId, fallback: definition.options };
      } else if (dropdown) {
        const values = (b.options ?? []).map(v => v.toLowerCase());
        if (!values.length || new Set(values).size !== values.length) {
          throw new ValidationError('Enter at least one option and remove duplicates', {});
        }
      }
      const existing = await prisma.customFieldDefinition.findFirst({
        where: { tenantId: jwt.tenantId, entityType: b.entityType, apiKey }, select: { isActive: true },
      });
      // Never resurrect or reinterpret historic values under a reused label.
      if (existing && !existing.isActive && !b.apiKey) apiKey = apiKey.slice(0, 87) + '_' + randomUUID().replaceAll('-', '');
      const created = await p.customFieldDefinition.create({
        data: {
          tenantId: jwt.tenantId,
          entityType: b.entityType,
          name: b.name,
          apiKey,
          fieldType: b.fieldType,
          options: options as never,
          required: Boolean(b.required),
          showOnCard: Boolean(b.showOnCard),
          position: Number.isFinite(b.position) ? Number(b.position) : 0,
        },
      });
      return reply.status(201).send({ success: true, data: created });
    }
  );

  // Soft-delete a definition (kept for history; validation stops applying it).
  app.delete(
    '/api/v1/custom-fields/:id',
    { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
    async (req, reply) => {
      const jwt = (req as { user: JwtPayload }).user;
      const { id } = req.params as { id: string };
      const res = await p.customFieldDefinition.updateMany({
        where: { id, tenantId: jwt.tenantId },
        data: { isActive: false },
      });
      return reply.send({ success: true, data: { id, deleted: res.count > 0 } });
    }
  );
}
