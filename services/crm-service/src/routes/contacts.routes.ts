import { verifyContactOwner } from '../lib/contact-owner.js';
import { requireEditableInput } from '../lib/write-guards.js';
import { getReadBlockedFields, maskFieldPermissions } from '../lib/write-guards.js';
import { RecordContactPatch } from '../lib/record-patch.js';
import { readableDuplicates } from '../lib/readable-duplicates.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import {
  PERMISSIONS,
  requirePermission,
  ValidationError,
} from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import {
  ContactListQuerySchema,
  CreateContactSchema,
  IdParamSchema,
  PaginationSchema,
} from '@nexus/validation';
import type { CrmPrisma } from '../prisma.js';
import { createContactsService } from '../services/contacts.service.js';
import { createAttachmentsService } from '../services/attachments.service.js';
import { getFieldHistory } from '../lib/field-history.js';
import { parentSharingRefusal } from '../lib/record-sharing-guard.js';
import { uploadToStorage } from '../lib/storage.js';
import { createCustomerRecordsUseCase } from '../use-cases/customer-records.use-case.js';
import { buildReadAccessContext, resolveSubordinateIds } from '../lib/access-context.js';
import { interceptForReview } from '../lib/review-process.js';
import { guardRecordWrite, partitionWritableRecords } from '../lib/record-write-guard.js';
import { canAccessRecord, filterReadableRecords } from '../lib/sharing.js';
import { withIdempotency } from '../lib/idempotency.js';
import type { EngineContext } from '@nexus/domain-core';
import { fileRecycleItem } from '../lib/internal-services.js';

// Imported staff may predate CUIDs. The identifier alone never authorizes assignment.
const staffId = z.string().max(128).regex(/^[a-zA-Z0-9_-]+$/);
const createBody = CreateContactSchema.extend({ ownerId: staffId });
const changeBody = RecordContactPatch.extend({ ownerId: staffId.optional() });
const contactFilters = ContactListQuerySchema.extend({ ownerId: staffId.optional() });
const ContactDealsPaginationQuery = PaginationSchema.pick({ page: true, limit: true });
const MassIdsSchema = z.object({ ids: z.array(z.string().cuid()).min(1).max(200) });
const ContactMassUpdateSchema = z.object({
  ids: z.array(z.string().cuid()).min(1).max(200),
  data: z.object({
    ownerId: staffId.optional(),
    tags: z.array(z.string()).optional(),
    customFields: z.record(z.string(), z.unknown()).optional(),
  }),
});
const MergeContactsSchema = z.object({
  primaryId: z.string().cuid(),
  secondaryId: z.string().cuid(),
  fieldChoices: z.record(z.string(), z.string()).optional(),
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

const ExternalIdParamSchema = z.object({ id: z.string().min(1) });

/**
 * Registers the `/api/v1/contacts/*` route family — Section 34.2 → "Contacts".
 */

export async function registerContactsRoutes(
  app: FastifyInstance,
  prisma: CrmPrisma,
  producer: NexusProducer
): Promise<void> {
  const contacts = createContactsService(prisma, producer);
  const attachments = createAttachmentsService(prisma);
  const customerRecords = createCustomerRecordsUseCase({
    services: {
      contact: {
        create: (tenantId, data, creatorId, creatorName) => contacts.createContact(tenantId, data as never, creatorId, creatorName),
        get: (tenantId, id) => contacts.getContactById(tenantId, id) as Promise<Record<string, unknown>>,
        update: (tenantId, id, updates, userId, userName, roles, ifMatch) => contacts.updateContact(tenantId, id, updates as never, userId, userName, roles, ifMatch),
        archive: (tenantId, id, deletedBy, deletedByName) => contacts.deleteContact(tenantId, id, deletedBy, deletedByName),
        restore: (tenantId, id) => contacts.restoreContact(tenantId, id),
      },
      account: {
        create: async () => undefined,
        get: async () => ({}),
        update: async () => undefined,
        archive: async () => undefined,
        restore: async () => undefined,
      },
    },
    repositories: {
      contact: prisma.contact as never,
      account: prisma.account as never,
    },
    leadRepository: prisma.lead as never,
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
        '/contacts',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const parsed = contactFilters.safeParse(request.query);
          if (!parsed.success) {
            throw new ValidationError('Invalid query', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const q = parsed.data;
          // Record-level sharing: a list filtered by a parent record the caller
          // cannot read is the same leak as the tab, expressed as a list.
          const denied = await parentSharingRefusal(prisma, jwt, request.id, [['account', q.accountId]], request.headers.authorization);
          if (denied) return reply.code(denied.status).send(denied.body);
          const access = await buildReadAccessContext(jwt, 'contact', request.headers.authorization, prisma);
          const team = access.teamIds ?? await resolveSubordinateIds(jwt, request.headers.authorization);
          const result = await contacts.listContacts(jwt.tenantId, {
            accountId: q.accountId,
            ownerId: q.ownerId,
            search: q.search,
            isActive: q.isActive,
          }, {
            page: q.page,
            limit: q.limit,
            sortBy: q.sortBy,
            sortDir: q.sortDir,
          }, access, rows => filterReadableRecords(prisma, jwt.tenantId, jwt, 'contact', rows, team));
          return reply.send({ success: true, data: result });
        }
      );

      const personFields = z.object({
        type:z.enum(['contact','lead']).default('contact'),
        email:z.string().trim().max(320).optional(),
        phone:z.string().trim().max(60).optional(),
        country:z.string().trim().max(120).optional(),
        firstName:z.string().trim().max(150).optional(),
        lastName:z.string().trim().max(150).optional(),
      });
      async function checkPerson(request: FastifyRequest, reply: FastifyReply) {
        const jwt = request.user as JwtPayload;
        const input = personFields.safeParse(request.method === 'POST' ? request.body : request.query);
        if (!input.success) throw new ValidationError('Invalid duplicate check');
        const {type,email,phone,country,firstName,lastName} = input.data;
        await requirePermission(type === 'lead' ? PERMISSIONS.LEADS.READ : PERMISSIONS.CONTACTS.READ)(request, reply);
        if (reply.sent) return;
        const hidden = await getReadBlockedFields(prisma,jwt.tenantId,type,jwt.roles ?? []);
        const hideName = hidden.has('firstName') || hidden.has('lastName');
        const results = await customerRecords.checkPersonDuplicates(engineContextFromJwt(request.id, jwt), {
          type,email:hidden.has('email')?undefined:email,
          phone:hidden.has('phone') || (type==='contact' && hidden.has('mobile'))?undefined:phone,
          country,firstName:hideName?undefined:firstName,lastName:hideName?undefined:lastName,
        });
        const readable = await readableDuplicates(prisma, jwt, type, results, request.headers.authorization);
        const duplicates = readable.map(match=>({
          ...match,name:hideName?'Existing record':match.name,email:hidden.has('email')?undefined:match.email,
        }));
        return reply.header('Cache-Control', 'no-store').send({ success: true, data: { duplicates } });
      }
      r.get('/duplicates/check', checkPerson);
      // The editor uses POST so personal information stays out of URL logs.
      r.post('/duplicates/people', checkPerson);

      r.post(
        '/contacts',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.CREATE) },
        async (request, reply) => {
          const parsed = createBody.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          await requireEditableInput(prisma, jwt.tenantId, 'contact', jwt.roles ?? [], request.body);
          await verifyContactOwner(jwt, request.headers.authorization, parsed.data.ownerId);
          if (parsed.data.accountId) {
            const denied = await parentSharingRefusal(prisma, jwt, request.id, [['account', parsed.data.accountId]], request.headers.authorization);
            if (denied) return reply.code(denied.status).send(denied.body);
          }
          const { statusCode, body } = await withIdempotency(prisma, request, jwt.tenantId, async () => {
            const contact = await customerRecords.create(engineContextFromJwt(request.id, jwt), {
              entityType: 'contact',
              data: parsed.data as Record<string, unknown>,
            });
            return { statusCode: 201, body: { success: true, data: contact } };
          });
          return reply.code(statusCode).send(body);
        }
      );

      r.get(
        '/contacts/:id/email-threads',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const q = PaginationSchema.parse(request.query);
          const data = await prisma.emailThread.findMany({
            where: { tenantId: jwt.tenantId, contactId: id },
            include: { messages: { orderBy: { sentAt: 'desc' }, take: 50 } },
            orderBy: { lastMessageAt: 'desc' },
            skip: (q.page - 1) * q.limit,
            take: q.limit,
          });
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/contacts/:id/mail',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const data = await prisma.emailThread.findMany({
            where: { tenantId: jwt.tenantId, contactId: id },
            include: { messages: { orderBy: { sentAt: 'desc' } } },
            orderBy: { lastMessageAt: 'desc' },
          });
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/contacts/:id/deals',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = IdParamSchema.parse(request.params);
          const q = ContactDealsPaginationQuery.safeParse(request.query);
          const pagination = q.success ? q.data : { page: 1, limit: 25 };
          const result = await contacts.listContactDeals(jwt.tenantId, id, pagination);
          const visible = await filterReadableRecords(prisma,jwt.tenantId,jwt,'deal',result.data,
            await resolveSubordinateIds(jwt,request.headers.authorization));
          const rows = await maskFieldPermissions(prisma,jwt.tenantId,'deal',visible,jwt.roles ?? []);
          return reply.send({ success: true, data: {...result,data:rows} });
        }
      );

      r.get(
        '/contacts/:id/timeline',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = IdParamSchema.parse(request.params);
          const result = await contacts.getContactTimeline(jwt.tenantId, id);
          return reply.send({ success: true, data: result });
        }
      );

      r.get(
        '/contacts/:id/attachments',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const data = await attachments.listAttachments(jwt.tenantId, 'contact', id, { page: q.page, limit: q.limit });
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/contacts/:id/documents',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const data = await attachments.listAttachments(jwt.tenantId, 'contact', id, { page: q.page, limit: q.limit });
          return reply.send({ success: true, data });
        }
      );

      r.post(
        '/contacts/:id/documents',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const body = AttachmentBodySchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          const storageKey = body.storageKey ?? (await uploadToStorage({
            fileName: body.fileName,
            mimeType: body.mimeType,
            contentBase64: body.contentBase64,
            tenantId: jwt.tenantId,
            entityType: 'CONTACT',
            entityId: id,
            uploadedBy: jwt.sub,
          }));
          const data = await attachments.createAttachment(
            jwt.tenantId,
            'contact',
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
        '/contacts/:id/field-history',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const { id } = ExternalIdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const data = await getFieldHistory(prisma, jwt.tenantId, 'contact', id, undefined, jwt.roles ?? []);
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/contacts/:id/audit',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const { id } = ExternalIdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const [fieldChanges, attachmentsRows] = await Promise.all([
            getFieldHistory(prisma, jwt.tenantId, 'contact', id, undefined, jwt.roles ?? []),
            prisma.attachment.findMany({
              where: { tenantId: jwt.tenantId, module: 'contact', recordId: id },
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
        '/contacts/:id/outbox',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = ExternalIdParamSchema.parse(request.params);
          const data = await prisma.outboxMessage.findMany({
            where: {
              tenantId: jwt.tenantId,
              OR: [{ aggregateId: id }, { payload: { path: ['payload', 'contactId'], equals: id } }],
            },
            select: { id: true, eventType: true, status: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take: 100,
          });
          return reply.send({ success: true, data });
        }
      );

      r.post(
        '/contacts/:id/attachments',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const body = AttachmentBodySchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          const storageKey = body.storageKey ?? (await uploadToStorage({
            fileName: body.fileName,
            mimeType: body.mimeType,
            contentBase64: body.contentBase64,
            tenantId: jwt.tenantId,
            entityType: 'CONTACT',
            entityId: id,
            uploadedBy: jwt.sub,
          }));
          const uploadedBy = jwt.sub;
          const data = await attachments.createAttachment(
            jwt.tenantId,
            'contact',
            id,
            {
              fileName: body.fileName,
              fileSize: body.fileSize,
              mimeType: body.mimeType,
              storageKey,
            },
            uploadedBy
          );
          return reply.code(201).send({ success: true, data });
        }
      );

      r.delete(
        '/contacts/:id/attachments/:attachmentId',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.UPDATE) },
        async (request, reply) => {
          const p = AttachmentIdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const data = await attachments.deleteAttachment(jwt.tenantId, p.attachmentId);
          if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });
          return reply.send({ success: true, data });
        }
      );

      r.patch(
        '/contacts/mass-update',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.UPDATE) },
        async (request, reply) => {
          const body = ContactMassUpdateSchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          await verifyContactOwner(jwt, request.headers.authorization, body.data.ownerId);
          const { allowed, skipped } = await partitionWritableRecords(prisma, jwt, 'contact', body.ids, request.headers.authorization);
          const data = allowed.length
            ? await customerRecords.massUpdate(engineContextFromJwt(request.id, jwt), {
                entityType: 'contact',
                ids: allowed,
                data: body.data,
              })
            : { count: 0 };
          return reply.send({ success: true, data: { ...data, skipped } });
        }
      );

      r.delete(
        '/contacts/mass-delete',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.DELETE) },
        async (request, reply) => {
          const body = MassIdsSchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          const { allowed, skipped } = await partitionWritableRecords(prisma, jwt, 'contact', body.ids, request.headers.authorization);
          const data = allowed.length
            ? await customerRecords.massArchive(engineContextFromJwt(request.id, jwt), {
                entityType: 'contact',
                ids: allowed,
              })
            : { count: 0 };
          return reply.send({ success: true, data: { ...data, skipped } });
        }
      );

      r.get(
        '/contacts/:id',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const params = IdParamSchema.safeParse(request.params);
          if (!params.success) {
            return reply.code(422).send({ success: false, error: {
              code: 'VALIDATION_ERROR', message: 'Invalid contact ID', details: params.error.flatten(), requestId: request.id,
            } });
          }
          const { id } = params.data;
          const jwt = request.user as JwtPayload;
          const access = await buildReadAccessContext(jwt, 'contact', request.headers.authorization, prisma);
          const contact = await contacts.getContactById(jwt.tenantId, id, access);
          // Record-level sharing (fail-closed): deny read if not accessible.
          if (contact) {
            const allowed = await canAccessRecord(
              prisma, jwt.tenantId, jwt, 'contact',
              contact as unknown as Record<string, unknown>, 'read',
              await resolveSubordinateIds(jwt, request.headers.authorization)
            );
            if (!allowed) {
              return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have read access to this record', requestId: request.id } });
            }
          }
          return reply.send({ success: true, data: contact });
        }
      );

      r.patch(
        '/contacts/:id',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = changeBody.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          await requireEditableInput(prisma, jwt.tenantId, 'contact', jwt.roles ?? [], request.body);
          // Data-governance guard (opt-in): record lock (423) → sharing write (403).
          const guard = await guardRecordWrite(prisma, jwt, 'contact', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          if (parsed.data.accountId) {
            const denied = await parentSharingRefusal(prisma, jwt, request.id, [['account', parsed.data.accountId]], request.headers.authorization);
            if (denied) return reply.code(denied.status).send(denied.body);
          }
          if (parsed.data.ownerId && parsed.data.ownerId !== jwt.sub) {
            const current = await prisma.contact.findFirst({ where: { id, tenantId: jwt.tenantId }, select: { ownerId: true } });
            if (current?.ownerId !== parsed.data.ownerId) {
              await verifyContactOwner(jwt, request.headers.authorization, parsed.data.ownerId);
            }
          }
          // Maker-checker: if a review process gates any edited field, divert the
          // whole change into a PendingChange and return 202 instead of writing.
          const review = await interceptForReview(prisma, {
            ifMatch: request.headers['if-match'],
            tenantId: jwt.tenantId,
            module: 'contact',
            recordId: id,
            changes: parsed.data as Record<string, unknown>,
            submittedById: jwt.sub,
          });
          if (review) {
            return reply.code(202).send({ success: true, pendingChangeId: review.pendingChangeId, requiresReview: true });
          }
          const contact = await customerRecords.update(engineContextFromJwt(request.id, jwt), {
            ifMatch: request.headers['if-match'],
            entityType: 'contact',
            id,
            data: parsed.data as Record<string, unknown>,
          });
          return reply.send({ success: true, data: contact });
        }
      );

      r.post(
        '/contacts/merge',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.UPDATE) },
        async (request, reply) => {
          const parsed = MergeContactsSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          for (const recordId of [parsed.data.primaryId, parsed.data.secondaryId]) {
            const guard = await guardRecordWrite(prisma, jwt, 'contact', recordId, request.headers.authorization);
            if (!guard.ok) return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const contact = await contacts.mergeContacts(
            jwt.tenantId,
            parsed.data.primaryId,
            parsed.data.secondaryId,
            parsed.data.fieldChoices ?? {},
            jwt.sub
          );
          return reply.send({ success: true, data: contact });
        }
      );

      r.delete(
        '/contacts/:id',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.DELETE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          // Data-governance guard (opt-in): record lock (423) → sharing write (403).
          const guard = await guardRecordWrite(prisma, jwt, 'contact', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const data = await customerRecords.archive(engineContextFromJwt(request.id, jwt), { entityType: 'contact', id });
          return reply.send({ success: true, data });
        }
      );

      r.post(
        '/contacts/:id/restore',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          // Data-governance guard (opt-in): record lock (423) → sharing write (403).
          const guard = await guardRecordWrite(prisma, jwt, 'contact', id, request.headers.authorization, 'archived');
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const contact = await customerRecords.restore(engineContextFromJwt(request.id, jwt), { entityType: 'contact', id });
          return reply.send({ success: true, data: contact });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
