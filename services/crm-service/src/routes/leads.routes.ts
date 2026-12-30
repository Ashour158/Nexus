import { parentSharingRefusal } from '../lib/record-sharing-guard.js';
import { requireEditableInput } from '../lib/write-guards.js';
import { RecordLeadPatch } from '../lib/record-patch.js';
import { eligibleLeadOwner } from '../lib/lead-assignee.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import {
  checkPermission,
  ConflictError,
  PERMISSIONS,
  requirePermission,
  ValidationError,
} from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import {
  ConvertLeadSchema,
  CreateLeadSchema,
  IdParamSchema,
  LeadListQuerySchema,
  PaginationSchema,
} from '@nexus/validation';
import type { CrmPrisma } from '../prisma.js';
import { createLeadsService, type LeadConversionResult } from '../services/leads.service.js';
import { createAttachmentsService } from '../services/attachments.service.js';
import { getFieldHistory } from '../lib/field-history.js';
import { uploadToStorage } from '../lib/storage.js';
import { createSalesRecordsUseCase } from '../use-cases/sales-records.use-case.js';
import { buildReadAccessContext, resolveSubordinateIds } from '../lib/access-context.js';
import { canAccessRecord, filterReadableRecords } from '../lib/sharing.js';
import { maskFieldPermissions } from '../lib/write-guards.js';
import { guardRecordWrite } from '../lib/record-write-guard.js';
import { leadDirectory } from '../lib/lead-routing.js';
import { withIdempotency } from '../lib/idempotency.js';
import type { EngineContext } from '@nexus/domain-core';
import { fileRecycleItem } from '../lib/internal-services.js';

const MassIdsSchema = z.object({ ids: z.array(z.string().cuid()).min(1).max(200) });
const LeadMassUpdateSchema = z.object({
  ids: z.array(z.string().cuid()).min(1).max(200),
  data: z.object({
    ownerId: z.string().cuid().optional(),
    status: z.enum(['NEW', 'ASSIGNED', 'WORKING', 'QUALIFIED', 'UNQUALIFIED']).optional(),
    rating: z.enum(['HOT', 'WARM', 'COLD']).optional(),
  }),
});
const AttachmentBodySchema = z.object({
  fileName: z.string().min(1),
  fileSize: z.number().int().min(0),
  mimeType: z.string().min(1),
  contentBase64: z.string().optional(),
  storageKey: z.string().optional(),
});
const AttachmentIdParamSchema = z.object({
  id: z.string().cuid(),
  attachmentId: z.string().cuid(),
});
const LeadStatusEnum = z.enum([
  'NEW',
  'ASSIGNED',
  'WORKING',
  'QUALIFIED',
  'UNQUALIFIED',
  'CONVERTED',
]);
const LeadStatusBodySchema = z.object({ status: LeadStatusEnum });

/**
 * Registers the `/api/v1/leads/*` route family — Section 34.2 → "Leads".
 */

export async function registerLeadsRoutes(
  app: FastifyInstance,
  prisma: CrmPrisma,
  producer: NexusProducer
): Promise<void> {
  const leads = createLeadsService(prisma, producer);
  const attachments = createAttachmentsService(prisma);

  // Archived leads are their own recovery records. Never require a second
  // service's snapshot, which can be missing or stale after bulk operations.
  function archiveScope(jwt: JwtPayload) {
    const admin = jwt.roles?.some(role => role === 'SUPER_ADMIN' || role === 'ADMIN');
    return { tenantId: jwt.tenantId, deletedAt: { not: null }, ...(admin ? {} : { ownerId: jwt.sub }) };
  }

  async function visibleDuplicates(jwt: JwtPayload, token: string | undefined, matches: Array<{ id: string; matchReason?: unknown }>) {
    if (!matches.length || !checkPermission(jwt.permissions ?? [], PERMISSIONS.LEADS.READ)) return [];
    const access = await buildReadAccessContext(jwt, 'lead', token, prisma);
    const records = await prisma.lead.findMany({
      where: { tenantId: jwt.tenantId, id: { in: matches.map(match => match.id) }, AND: [access.ownershipWhere] },
    });
    const visible = await filterReadableRecords(prisma, jwt.tenantId, jwt, 'lead', records, await resolveSubordinateIds(jwt, token));
    return maskFieldPermissions(prisma, jwt.tenantId, 'lead', visible.map(({id,firstName,lastName,email}) => ({
      id, firstName, lastName, email, matchReason: matches.find(match => match.id === id)?.matchReason,
    })), access.roles);
  }

  async function massChange(jwt: JwtPayload, ids: string[], authorization: string | undefined,
    change: (id: string) => Promise<{ count: number }>) {
    const skipped: { id: string; code: string; status: number; message: string }[] = [];
    let count = 0;
    for (const id of new Set(ids)) {
      try {
        const guard = await guardRecordWrite(prisma, jwt, 'lead', id, authorization);
        if (!guard.ok) {
          skipped.push({ id, code: guard.code, status: guard.status, message: guard.message });
          continue;
        }
        const result = await change(id);
        if (result.count !== 1) throw new Error('Lead unavailable');
        count++;
      } catch {
        skipped.push({ id, code: 'UNCONFIRMED', status: 500, message: 'Check this lead before retrying.' });
      }
    }
    return { count, skipped };
  }
  const salesRecords = createSalesRecordsUseCase({
    leads: {
      create: (tenantId, data, force, creatorId, creatorName) => leads.createLead(tenantId, data as never, force, creatorId, creatorName),
      get: (tenantId, id) => leads.getLeadById(tenantId, id) as Promise<Record<string, unknown>>,
      update: (tenantId, id, data, userId, userName, roles, ifMatch) => leads.updateLead(tenantId, id, data as never, userId, userName, roles, ifMatch),
      archive: (tenantId, id, deletedBy, deletedByName) => leads.deleteLead(tenantId, id, deletedBy, deletedByName),
      restore: (tenantId, id) => leads.restoreLead(tenantId, id),
      convert: (tenantId, id, data) => leads.convertLead(tenantId, id, data as never),
      findDuplicates: (tenantId, data) => leads.findDuplicateLeads(tenantId, data),
    },
    deals: {
      create: async () => undefined,
      get: async () => ({}),
      update: async () => undefined,
      archive: async () => undefined,
      restore: async () => undefined,
      moveStage: async () => undefined,
      markWon: async () => undefined,
      markLost: async () => undefined,
    },
    repositories: {
      lead: prisma.lead as never,
      deal: prisma.deal as never,
    },
    recycle: async (input) => {
      // Internal route with the mesh credential; see fileRecycleItem. The user
      // route this replaced requires a JWT, so the shared secret was 401'd on
      // every archive and the caller's catch made the failure look like success.
      await fileRecycleItem(input);
    },
  });

  function engineContextFromJwt(requestId: string, jwt: JwtPayload): EngineContext {
    return {
      audit: {
        actor: {
          userId: jwt.sub,
          tenantId: jwt.tenantId,
          email: jwt.email,
          displayName: (jwt as JwtPayload & {name?:string}).name || jwt.email,
          roles: jwt.roles ?? [],
          permissions: jwt.permissions ?? [],
        },
        requestId,
        correlationId: requestId,
        source: 'api',
      },
      now: new Date(),
    };
  }

  await app.register(
    async (r) => {
      r.get(
        '/leads',
        { preHandler: requirePermission(PERMISSIONS.LEADS.READ) },
        async (request, reply) => {
          const parsed = LeadListQuerySchema.extend({ archived: z.enum(['true','false']).optional(), sla: z.enum(['true','false']).optional(), queue: z.enum(['unassigned','overdue']).optional() }).safeParse(request.query);
          if (!parsed.success) {
            throw new ValidationError('Invalid query', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const q = parsed.data;
          const access = await buildReadAccessContext(jwt, 'lead', request.headers.authorization, prisma);
          if (q.archived === 'true') {
            if (!checkPermission(jwt.permissions ?? [], PERMISSIONS.LEADS.UPDATE)) {
              return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'Lead recovery requires update access.' } });
            }
            const data = await leads.archivedLeads(archiveScope(jwt), access, q.page, q.limit);
            return reply.header('Cache-Control','no-store').send({ success: true, data });
          }
          const result = await leads.listLeads(
            jwt.tenantId,
            {
              ownerId: q.ownerId,
              status: q.status,
              source: q.source,
              rating: q.rating,
              search: q.search, queue: q.queue, sla: q.sla === 'true',
            },
            { page: q.page, limit: q.limit, sortBy: q.sortBy, sortDir: q.sortDir },
            access, jwt, await resolveSubordinateIds(jwt, request.headers.authorization)
          );
          return reply.send({ success: true, data: result });
        }
      );

      r.post(
        '/leads',
        { preHandler: requirePermission(PERMISSIONS.LEADS.CREATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          await requireEditableInput(prisma, jwt.tenantId, 'lead', jwt.roles ?? [], request.body);
          const input = request.body as Record<string,unknown> | undefined;
          const parsed = CreateLeadSchema.extend({
            ownerId: z.string().max(128).regex(/^[a-zA-Z0-9_-]+$/),
            assignmentMode: z.enum(['auto','manual']).optional(),
          }).safeParse(input?.assignmentMode === 'auto' ? { ...input, ownerId: jwt.sub } : input);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const force = (request.query as Record<string, string>)?.force === 'true';
          const linked = parsed.data.customFields?.linkedAccountId;
          if (linked === undefined && parsed.data.customFields?.customerKind === 'ORGANIZATION') {
            throw new ValidationError('Select or create a business account.');
          }
          if (linked !== undefined) {
            if (typeof linked !== 'string' || !IdParamSchema.shape.id.safeParse(linked).success ||
              parsed.data.customFields.customerKind !== 'ORGANIZATION') throw new ValidationError('Choose a valid business account.');
            const denied = await parentSharingRefusal(prisma, jwt, request.id, [['account', linked]], request.headers.authorization);
            if (denied) return reply.code(denied.status).send(denied.body);
            const parent = await prisma.account.findFirst({
              where:{id:linked,tenantId:jwt.tenantId,deletedAt:null,status:{not:'INACTIVE'},accountKind:'ORGANIZATION'},select:{name:true},
            });
            if (!parent) throw new ValidationError('Choose a current business account.');
            parsed.data.company = parent.name;
          }
          const createData: Record<string, unknown> = { ...parsed.data, assignedBy: jwt.sub };
          if (parsed.data.assignmentMode === 'auto') {
            // Verify only the matched owner against Auth. Never persist the bearer.
            createData.verifyTerritoryOwner = (id: string) =>
              eligibleLeadOwner(id, '', request.headers.authorization);
          }
          if (parsed.data.assignmentMode !== 'auto' && !(await eligibleLeadOwner(parsed.data.ownerId, jwt.sub, request.headers.authorization))) {
            throw new ValidationError('Cannot verify that owner. Choose an active workspace member or retry.');
          }
          try {
            // ConflictError (duplicate) propagates OUT of withIdempotency and is
            // handled below — it is never persisted, so a later retry re-runs.
            const { statusCode, body } = await withIdempotency(prisma, request, jwt.tenantId, async () => {
              if (parsed.data.assignmentMode === 'auto' && await prisma.assignmentRule.findFirst({
                where: { tenantId: jwt.tenantId, module: 'lead', isActive: true }, select: { id: true },
              })) createData.directory = await leadDirectory(request.headers.authorization);
              const lead = await salesRecords.create(engineContextFromJwt(request.id, jwt), {
                entityType: 'lead',
                data: createData,
                force,
              });
              return { statusCode: 201, body: { success: true, data: lead } };
            });
            return reply.code(statusCode).send(body);
          } catch (err) {
            if (err instanceof ConflictError && (err as any).duplicates) {
              return reply.code(409).send({
                success: false,
                error: {
                  code: 'DUPLICATE',
                  message: 'Possible duplicates found',
                  details: { duplicates: await visibleDuplicates(jwt, request.headers.authorization, (err as any).duplicates) },
                },
              });
            }
            throw err;
          }
        }
      );

      r.post(
        '/leads/:id/attachments',
        { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const body = AttachmentBodySchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          const storageKey = body.storageKey ?? (await uploadToStorage({
            fileName: body.fileName,
            mimeType: body.mimeType,
            contentBase64: body.contentBase64,
            tenantId: jwt.tenantId,
            entityType: 'LEAD',
            entityId: id,
            uploadedBy: jwt.sub,
          }));
          const data = await attachments.createAttachment(
            jwt.tenantId,
            'lead',
            id,
            {
              fileName: body.fileName,
              fileSize: body.fileSize,
              mimeType: body.mimeType,
              storageKey,
            },
            jwt.sub
          );
          return reply.code(201).send({ success: true, data });
        }
      );

      r.get(
        '/leads/:id/attachments',
        { preHandler: requirePermission(PERMISSIONS.LEADS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const data = await attachments.listAttachments(jwt.tenantId, 'lead', id, { page: q.page, limit: q.limit });
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/leads/:id/documents',
        { preHandler: requirePermission(PERMISSIONS.LEADS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const data = await attachments.listAttachments(jwt.tenantId, 'lead', id, { page: q.page, limit: q.limit });
          return reply.send({ success: true, data });
        }
      );

      r.post(
        '/leads/:id/documents',
        { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const body = AttachmentBodySchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          const storageKey = body.storageKey ?? (await uploadToStorage({
            fileName: body.fileName,
            mimeType: body.mimeType,
            contentBase64: body.contentBase64,
            tenantId: jwt.tenantId,
            entityType: 'LEAD',
            entityId: id,
            uploadedBy: jwt.sub,
          }));
          const data = await attachments.createAttachment(
            jwt.tenantId,
            'lead',
            id,
            {
              fileName: body.fileName,
              fileSize: body.fileSize,
              mimeType: body.mimeType,
              storageKey,
            },
            jwt.sub
          );
          return reply.code(201).send({ success: true, data });
        }
      );

      r.get(
        '/leads/:id/field-history',
        { preHandler: requirePermission(PERMISSIONS.LEADS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          await leads.getLeadById(jwt.tenantId, id);
          const data = await getFieldHistory(prisma, jwt.tenantId, 'lead', id, undefined, jwt.roles ?? []);
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/leads/:id/audit',
        { preHandler: requirePermission(PERMISSIONS.LEADS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          await leads.getLeadById(jwt.tenantId, id);
          const [fieldChanges, attachmentsRows] = await Promise.all([
            getFieldHistory(prisma, jwt.tenantId, 'lead', id, undefined, jwt.roles ?? []),
            prisma.attachment.findMany({
              where: { tenantId: jwt.tenantId, module: 'lead', recordId: id },
              orderBy: { createdAt: 'desc' },
              take: 50,
            }),
          ]);
          const data = [
            ...fieldChanges.map((item) => ({
              id: item.id,
              type: 'field.changed',
              actorId: item.changedBy,
              actorName: item.changedByName,
              description: `${item.fieldName} changed`,
              createdAt: item.changedAt,
              metadata: item,
            })),
            ...attachmentsRows.map((item) => ({
              id: item.id,
              type: 'document.attached',
              actorId: item.uploadedBy,
              actorName: null,
              description: `${item.fileName} attached`,
              createdAt: item.createdAt,
              metadata: item,
            })),
          ].sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime());
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/leads/:id/outbox',
        { preHandler: requirePermission(PERMISSIONS.LEADS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          await leads.getLeadById(jwt.tenantId, id);
          const data = await prisma.outboxMessage.findMany({
            where: {
              tenantId: jwt.tenantId,
              OR: [{ aggregateId: id }, { payload: { path: ['payload', 'leadId'], equals: id } }],
            },
            select: { id: true, eventType: true, status: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take: 100,
          });
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/leads/:id/duplicates',
        { preHandler: requirePermission(PERMISSIONS.LEADS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const matches = await salesRecords.checkLeadDuplicates(engineContextFromJwt(request.id, jwt), { leadId: id });
          const data = await visibleDuplicates(jwt, request.headers.authorization, matches);
          return reply.send({ success: true, data });
        }
      );

      r.delete(
        '/leads/:id/attachments/:attachmentId',
        { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) },
        async (request, reply) => {
          const p = AttachmentIdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const data = await attachments.deleteAttachment(jwt.tenantId, p.attachmentId);
          if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Attachment not found', requestId: request.id } });
          return reply.send({ success: true, data });
        }
      );

      r.patch(
        '/leads/mass-update',
        { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) },
        async (request, reply) => {
          const body = LeadMassUpdateSchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          if (body.data.ownerId) {
            if (!jwt.roles?.some(role => ['manager', 'admin', 'sales_manager', 'super_admin'].includes(role.toLowerCase()))) {
              return reply.code(403).send({ success: false, error: 'Manager permission required.' });
            }
            if (!(await eligibleLeadOwner(body.data.ownerId, jwt.sub, request.headers.authorization))) return reply.code(400).send({ success: false, error: 'Invalid owner.' });
          }
          const data = await massChange(jwt, body.ids, request.headers.authorization, id =>
            salesRecords.massUpdate(engineContextFromJwt(request.id, jwt), { entityType: 'lead', ids: [id], data: body.data }));
          return reply.send({ success: true, data });
        }
      );

      r.delete(
        '/leads/mass-delete',
        { preHandler: requirePermission(PERMISSIONS.LEADS.DELETE) },
        async (request, reply) => {
          const body = MassIdsSchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          const data = await massChange(jwt, body.ids, request.headers.authorization, id =>
            leads.deleteLead(jwt.tenantId, id, jwt.sub, jwt.email).then(() => ({ count: 1 })));
          return reply.send({ success: true, data });
        }
      );

      r.post(
        '/leads/:id/convert',
        { preHandler: requirePermission(PERMISSIONS.LEADS.CONVERT) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = ConvertLeadSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const guard = await guardRecordWrite(prisma, jwt, 'lead', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          if (parsed.data.accountId) {
            const denied = await parentSharingRefusal(prisma, jwt, request.id, [['account', parsed.data.accountId]], request.headers.authorization);
            if (denied) return reply.code(denied.status).send(denied.body);
          }
          if (parsed.data.createDeal && parsed.data.dealAmount !== undefined) {
            await requireEditableInput(prisma, jwt.tenantId, 'deal', jwt.roles ?? [], { amount: parsed.data.dealAmount });
          }
          const result = await salesRecords.convertLead(engineContextFromJwt(request.id, jwt), {
            leadId: id,
            data: parsed.data as Record<string, unknown>,
          }) as LeadConversionResult;
          const { lead, contact, account, deal } = result;
          return reply.send({ success: true, data: {
            lead, account, contact, deal,
            leadId: lead.id, accountId: account.id, contactId: contact.id, dealId: deal?.id,
          } });
        }
      );

      // ─── STATUS (Kanban) ────────────────────────────────────────────────
      // Web `useUpdateLeadStatus` PATCHes here when a card is dragged between
      // columns. Delegates to the status-transition service, which emits
      // `lead.updated` and (for QUALIFIED/UNQUALIFIED) `lead.qualified`.
      r.patch(
        '/leads/:id/status',
        { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = LeadStatusBodySchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const guard = await guardRecordWrite(prisma, jwt, 'lead', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const lead = await leads.transitionLeadStatus(
            jwt.tenantId,
            id,
            parsed.data.status,
            jwt.sub,
            jwt.email,
            jwt.roles ?? []
          );
          return reply.send({ success: true, data: lead });
        }
      );

      // ─── QUALIFY ────────────────────────────────────────────────────────
      r.post(
        '/leads/:id/qualify',
        { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const guard = await guardRecordWrite(prisma, jwt, 'lead', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const lead = await leads.transitionLeadStatus(
            jwt.tenantId,
            id,
            'QUALIFIED',
            jwt.sub,
            jwt.email,
            jwt.roles ?? []
          );
          return reply.send({ success: true, data: lead });
        }
      );

      // ─── DISQUALIFY ─────────────────────────────────────────────────────
      r.post(
        '/leads/:id/disqualify',
        { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const guard = await guardRecordWrite(prisma, jwt, 'lead', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const lead = await leads.transitionLeadStatus(
            jwt.tenantId,
            id,
            'UNQUALIFIED',
            jwt.sub,
            jwt.email,
            jwt.roles ?? []
          );
          return reply.send({ success: true, data: lead });
        }
      );

      r.get(
        '/leads/:id',
        { preHandler: requirePermission(PERMISSIONS.LEADS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const access = await buildReadAccessContext(jwt, 'lead', request.headers.authorization, prisma);
          const lead = await leads.getLeadById(jwt.tenantId, id, access);
          // Record-level sharing (fail-closed): deny read if not accessible.
          if (lead) {
            const allowed = await canAccessRecord(
              prisma, jwt.tenantId, jwt, 'lead',
              lead as unknown as Record<string, unknown>, 'read',
              await resolveSubordinateIds(jwt, request.headers.authorization)
            );
            if (!allowed) {
              return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have read access to this record', requestId: request.id } });
            }
          }
          if (lead.territoryId && lead.assignedTo) {
            const assignment = await prisma.leadRoutingEvent.findFirst({
              where: { tenantId: jwt.tenantId, leadId: id, territoryId: lead.territoryId, salesRepId: lead.assignedTo, deletedAt: null },
              select: { createdAt: true, reason: true, alternativeRoutes: true, territory: { select: { name: true } } },
              orderBy: { createdAt: 'desc' },
            });
            if (assignment) {
              const details = assignment.alternativeRoutes as { nextMatch?: string; dueAt?: string } | null;
              Object.assign(lead, { assignment: {
                territory: assignment.territory.name, reason: assignment.reason, assignedAt: assignment.createdAt,
                nextMatch: details?.nextMatch, dueAt: details?.dueAt,
              } });
            }
          }
          return reply.send({ success: true, data: lead });
        }
      );

      r.patch(
        '/leads/:id',
        { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = RecordLeadPatch.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          await requireEditableInput(prisma, jwt.tenantId, 'lead', jwt.roles ?? [], request.body);
          const guard = await guardRecordWrite(prisma, jwt, 'lead', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          if (parsed.data.ownerId && !(await eligibleLeadOwner(parsed.data.ownerId, jwt.sub, request.headers.authorization))) {
            throw new ValidationError('Cannot verify that owner. Choose an active workspace member or retry.');
          }
          const lead = await salesRecords.update(engineContextFromJwt(request.id, jwt), {
            ifMatch: request.headers['if-match'],
            entityType: 'lead',
            id,
            data: parsed.data as Record<string, unknown>,
          });
          return reply.send({ success: true, data: lead });
        }
      );

      r.delete(
        '/leads/:id',
        { preHandler: requirePermission(PERMISSIONS.LEADS.DELETE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          // Data-governance guard (opt-in): record lock (423) → sharing write (403).
          const guard = await guardRecordWrite(prisma, jwt, 'lead', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          await leads.deleteLead(jwt.tenantId, id, jwt.sub, jwt.email);
          const data = { id, deleted: true };
          return reply.send({ success: true, data });
        }
      );

      r.post(
        '/leads/:id/restore',
        { preHandler: requirePermission(PERMISSIONS.LEADS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          // Data-governance guard (opt-in): record lock (423) → sharing write (403).
          const guard = await guardRecordWrite(prisma, jwt, 'lead', id, request.headers.authorization, 'archived');
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          if (!checkPermission(jwt.permissions ?? [], PERMISSIONS.LEADS.READ)) {
            return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'Lead recovery requires read access.' } });
          }
          const lead = await leads.restoreLead(jwt.tenantId, id, archiveScope(jwt).ownerId);
          return reply.send({ success: true, data: { id: lead.id } });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
