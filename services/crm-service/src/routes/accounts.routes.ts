import { registerAccountCodeRecovery } from './account-code-recovery.js';
import { renewalAccountParams } from '../lib/desk-renewal.js';
import { requireEditableInput } from '../lib/write-guards.js';
import { accountIdentityKeys } from '../services/dedup.service.js';
import { getReadBlockedFields, maskFieldPermissions } from '../lib/write-guards.js';
import { RecordAccountPatch } from '../lib/record-patch.js';
import { readableDuplicates } from '../lib/readable-duplicates.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import {
  isTenantScopedClient,
  resolveRecordScope,
  NotFoundError,
  PERMISSIONS,
  requirePermission,
  ValidationError,
} from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import {
  AccountListQuerySchema,
  CreateAccountSchema,
  IdParamSchema,
  PaginationSchema,
} from '@nexus/validation';
import type { CrmPrisma } from '../prisma.js';
import { createContactsService } from '../services/contacts.service.js';
import { parentSharingRefusal } from '../lib/record-sharing-guard.js';
import { createAccountsService } from '../services/accounts.service.js';
import { createAttachmentsService } from '../services/attachments.service.js';
import { uploadToStorage } from '../lib/storage.js';
import { getFieldHistory } from '../lib/field-history.js';
import { createCustomerRecordsUseCase } from '../use-cases/customer-records.use-case.js';
import { buildReadAccessContext, resolveSubordinateIds } from '../lib/access-context.js';
import { interceptForReview } from '../lib/review-process.js';
import { guardRecordWrite, partitionWritableRecords } from '../lib/record-write-guard.js';
import { canReadAccountDetail, filterReadableRecords } from '../lib/sharing.js';
import { withIdempotency } from '../lib/idempotency.js';
import type { EngineContext } from '@nexus/domain-core';
import { fileRecycleItem } from '../lib/internal-services.js';


const DealsForAccountQuerySchema = PaginationSchema.extend({
  status: z.enum(['OPEN', 'WON', 'LOST', 'DORMANT']).optional(),
  pipelineId: z.string().cuid().optional(),
});

const ContactsForAccountQuerySchema = PaginationSchema.extend({
  search: z.string().optional(),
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
const MassIdsSchema = z.object({ ids: z.array(z.string().cuid()).min(1).max(200) });
const AccountMassUpdateSchema = z.object({
  ids: z.array(z.string().cuid()).min(1).max(200),
  data: z.record(z.string(), z.unknown()),
});

/**
 * Registers the `/api/v1/accounts/*` route family — Section 34.2 → "Accounts".
 */
export async function registerAccountsRoutes(
  app: FastifyInstance,
  prisma: CrmPrisma,
  producer: NexusProducer
): Promise<void> {
  const accounts = createAccountsService(prisma, producer);
  const attachments = createAttachmentsService(prisma);
  const customerRecords = createCustomerRecordsUseCase({
    services: {
      contact: {
        create: async () => undefined,
        get: async () => ({}),
        update: async () => undefined,
        archive: async () => undefined,
        restore: async () => undefined,
      },
      account: {
        assertArchivable: accounts.assertArchivable,
        create: (tenantId, data) => accounts.createAccount(tenantId, data as never),
        get: (tenantId, id) => accounts.getAccountById(tenantId, id) as Promise<Record<string, unknown>>,
        update: (tenantId, id, updates, userId, userName, roles, ifMatch) => accounts.updateAccount(tenantId, id, updates as never, userId, userName, roles, ifMatch),
        archive: (tenantId, id, deletedBy, deletedByName) => accounts.deleteAccount(tenantId, id, deletedBy, deletedByName),
        restore: (tenantId, id) => accounts.restoreAccount(tenantId, id),
      },
    },
    repositories: {
      contact: prisma.contact as never,
      account: prisma.account as never,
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
      registerAccountCodeRecovery(r, prisma);
      r.get(
        '/accounts',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ) },
        async (request, reply) => {
          const parsed = AccountListQuerySchema.extend({ portfolio: z.literal('true').optional(), customerKind: z.enum(['INDIVIDUAL', 'ORGANIZATION']).optional() }).safeParse(request.query);
          if (!parsed.success) {
            throw new ValidationError('Invalid query', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const q = parsed.data;
          const access = await buildReadAccessContext(jwt, 'account', request.headers.authorization, prisma);
          const team = await resolveSubordinateIds(jwt, request.headers.authorization);
          const admin = jwt.roles?.some(role => role === 'SUPER_ADMIN' || role === 'ADMIN');
          const hidden = await getReadBlockedFields(prisma, jwt.tenantId, 'account', jwt.roles ?? []);
          if (['industry','tier','status','ownerId','type'].some(key => hidden.has(key) && q[key as keyof typeof q]) ||
              (q.customerKind && (hidden.has('accountKind') || hidden.has('status'))) ||
              (q.sortBy && hidden.has(q.sortBy))) {
            return reply.code(403).send({success:false,error:{code:'FORBIDDEN',message:'This filter or sort is unavailable.'}});
          }
          const result = await accounts.listAccounts(jwt.tenantId, {
            customerKind: q.customerKind,
            ownerId: q.ownerId,
            type: q.type,
            tier: q.tier,
            status: q.status,
            industry: q.industry,
            search: q.search,
          }, {
            page: q.page,
            limit: q.limit,
            sortBy: q.sortBy,
            sortDir: q.sortDir,
          }, access, admin ? undefined : rows => filterReadableRecords(prisma, jwt.tenantId, jwt, 'account', rows, team),
          q.portfolio ? hidden : undefined);
          return reply.send({ success: true, data: result });
        }
      );

      // Compare decrypted values inside this tenant and scope. Do not put contact details in URL logs.
      r.post('/accounts/possible-matches', {preHandler:requirePermission(PERMISSIONS.ACCOUNTS.READ)}, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const input = z.object({name:z.string().min(1).max(200),email:z.string().email().optional(),
          phone:z.string().max(30).optional(),country:z.string().max(100).optional()}).parse(request.body);
        const access = await buildReadAccessContext(jwt, 'account', request.headers.authorization, prisma);
        const team = await resolveSubordinateIds(jwt, request.headers.authorization);
        const hidden = await getReadBlockedFields(prisma, jwt.tenantId,'account',jwt.roles ?? []);
        const keys = new Set(accountIdentityKeys({...input,tenantId:jwt.tenantId}));
        const matches: Array<{name:string;reason:string}> = [];
        let cursor = '';
        do {
          const batch = await prisma.account.findMany({
            where:{tenantId:jwt.tenantId,deletedAt:null,AND:[access.ownershipWhere ?? {},{id:{gt:cursor}}]},
            orderBy:{id:'asc'},take:250,
          });
          const found = batch.flatMap(row => {
            const key = accountIdentityKeys(row).find(k => keys.has(k) && !hidden.has(k.split(':')[0]));
            const reason = key?.split(':')[0] ?? (!hidden.has('name') && row.name.trim().toLowerCase() === input.name.trim().toLowerCase() ? 'name' : '');
            return reason ? [{id:row.id, name:hidden.has('name')?'Existing account':row.name,reason}] : [];
          });
          if (found.length) {
            const visible = await filterReadableRecords(prisma,jwt.tenantId,jwt,'account',batch.filter(row => found.some(m=>m.id === row.id)),team);
            for (const match of found) if (visible.some(row=>row.id===match.id)) matches.push({name:match.name,reason:match.reason});
          }
          if (batch.length < 250 || matches.length >= 5) break;
          cursor = batch[batch.length-1].id;
        } while (cursor);
        return reply.send({success:true,data:matches.slice(0,5)});
      });

      r.post(
        '/accounts',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.CREATE) },
        async (request, reply) => {
          // Preserve the existing owner contract for third parties. Accept a
          // legacy key only when it matches the authenticated caller exactly.
          const caller = (request.user as JwtPayload).sub;
          const parsed = CreateAccountSchema.extend({
            ownerId: z.union([CreateAccountSchema.shape.ownerId, z.literal(caller)]),
          }).safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          if (parsed.data.code?.trim() && !jwt.roles?.includes('SUPER_ADMIN')) {
            return reply.code(403).send({success:false,error:{code:'FORBIDDEN',message:'Only a Super Admin can supply a reference when creating an account.'}});
          }
          await requireEditableInput(prisma, jwt.tenantId, 'account', jwt.roles ?? [], request.body);
          const { statusCode, body } = await withIdempotency(prisma, request, jwt.tenantId, async () => {
            const account = await customerRecords.create(engineContextFromJwt(request.id, jwt), {
              entityType: 'account',
              data: parsed.data as Record<string, unknown>,
            });
            return { statusCode: 201, body: { success: true, data: account } };
          });
          return reply.code(statusCode).send(body);
        }
      );

      r.get(
        '/accounts/:id/email-threads',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const data = await prisma.emailThread.findMany({
            where: { tenantId: jwt.tenantId, accountId: id },
            include: { messages: { orderBy: { sentAt: 'desc' } } },
            orderBy: { lastMessageAt: 'desc' },
          });
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/accounts/:id/health',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ) },
        async (request, reply) => {
          const { id } = await renewalAccountParams(prisma, request);
          const jwt = request.user as JwtPayload;
          const insight = await accounts.getAccountHealth(jwt.tenantId, id);
          return reply.send({ success: true, data: insight });
        }
      );

      r.get(
        '/accounts/:id/timeline',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const result = await accounts.getAccountTimeline(jwt.tenantId, id, {
            page: q.page,
            limit: Math.min(100, q.limit),
          });
          return reply.send({ success: true, data: result });
        }
      );

      r.get(
        '/accounts/:id/contacts',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ) },
        async (request, reply) => {
          const { id } = await renewalAccountParams(prisma, request);
          const q = ContactsForAccountQuerySchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          await requirePermission(PERMISSIONS.CONTACTS.READ)(request,reply);
          if (reply.sent) return;
          const denied = await parentSharingRefusal(prisma, jwt, request.id, [['account', id]], request.headers.authorization);
          if (denied) return reply.code(denied.status).send(denied.body);
          const access = await buildReadAccessContext(jwt, 'contact', request.headers.authorization, prisma);
          const team = access.teamIds ?? await resolveSubordinateIds(jwt, request.headers.authorization);
          const result = await createContactsService(prisma, producer).listContacts(jwt.tenantId,
            { accountId: id, search: q.search, isActive: true },
            { page: q.page, limit: q.limit, sortDir: 'desc' }, access,
            rows => filterReadableRecords(prisma, jwt.tenantId, jwt, 'contact', rows, team));
          return reply.send({ success: true, data: result });
        }
      );

      r.get(
        '/accounts/:id/deals',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ) },
        async (request, reply) => {
          const { id } = await renewalAccountParams(prisma, request);
          const q = DealsForAccountQuerySchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          await requirePermission(PERMISSIONS.DEALS.READ)(request,reply);
          if (reply.sent) return;
          const result = await accounts.listAccountDeals(jwt.tenantId, id, {
            page: q.page,
            limit: q.limit,
            status: q.status,
            pipelineId: q.pipelineId,
          });
          const visible = await filterReadableRecords(prisma,jwt.tenantId,jwt,'deal',result.data,await resolveSubordinateIds(jwt,request.headers.authorization));
          const data = await maskFieldPermissions(prisma,jwt.tenantId,'deal',visible,jwt.roles ?? []);
          return reply.send({ success: true, data: {...result,data} });
        }
      );

      r.get(
        '/accounts/:id/attachments',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const data = await attachments.listAttachments(jwt.tenantId, 'account', id, { page: q.page, limit: q.limit });
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/accounts/:id/field-history',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          await accounts.getAccountById(jwt.tenantId, id);
          const data = await getFieldHistory(prisma, jwt.tenantId, 'account', id, undefined, jwt.roles ?? []);
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/accounts/:id/audit',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          await accounts.getAccountById(jwt.tenantId, id);
          const [fieldChanges, attachmentsRows] = await Promise.all([
            getFieldHistory(prisma, jwt.tenantId, 'account', id, undefined, jwt.roles ?? []),
            prisma.attachment.findMany({
              where: { tenantId: jwt.tenantId, module: 'account', recordId: id },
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
        '/accounts/:id/outbox',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          await accounts.getAccountById(jwt.tenantId, id);
          const data = await prisma.outboxMessage.findMany({
            where: {
              tenantId: jwt.tenantId,
              OR: [{ aggregateId: id }, { payload: { path: ['payload', 'accountId'], equals: id } }],
            },
            select: { id: true, eventType: true, status: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take: 100,
          });
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/accounts/:id/duplicates',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const matches = await customerRecords.checkAccountDuplicates(engineContextFromJwt(request.id, jwt), { accountId: id });
          const data = await readableDuplicates(prisma, jwt, 'account', matches, request.headers.authorization);
          return reply.header('Cache-Control', 'no-store').send({ success: true, data });
        }
      );

      r.post(
        '/accounts/:id/attachments',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const body = AttachmentBodySchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          const storageKey = body.storageKey ?? (await uploadToStorage({
            fileName: body.fileName,
            mimeType: body.mimeType,
            contentBase64: body.contentBase64,
            tenantId: jwt.tenantId,
            entityType: 'ACCOUNT',
            entityId: id,
            uploadedBy: jwt.sub,
          }));
          const data = await attachments.createAttachment(
            jwt.tenantId,
            'account',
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

      r.delete(
        '/accounts/:id/attachments/:attachmentId',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.UPDATE) },
        async (request, reply) => {
          const p = AttachmentIdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const data = await attachments.deleteAttachment(jwt.tenantId, p.attachmentId);
          if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Attachment not found', requestId: request.id } });
          return reply.send({ success: true, data });
        }
      );

      r.get(
        '/accounts/:id',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.READ) },
        async (request, reply) => {
          const { id } = await renewalAccountParams(prisma, request);
          const jwt = request.user as JwtPayload;
          const own = resolveRecordScope(jwt.permissions ?? [], PERMISSIONS.ACCOUNTS.READ) === 'own';
          const detail = async (db: CrmPrisma) => {
            const account = await db.account.findFirst({ where: { id, tenantId: jwt.tenantId, deletedAt: null } });
            if (!account) throw new NotFoundError('Account', id);
            const access = await buildReadAccessContext(jwt, 'account', request.headers.authorization,
              undefined, { requireCompleteTeam: true });
            // Only explicit grants extend own scope. Team lookup stays outside pooled transactions.
            const subordinates = !own && account.ownerId !== jwt.sub
              ? access.teamIds ?? await resolveSubordinateIds(jwt, request.headers.authorization)
              : undefined;
            if (!await canReadAccountDetail(db, jwt, account, subordinates)) return null;
            return maskFieldPermissions(db, jwt.tenantId, 'account', account, access.roles);
          };
          const data = own && isTenantScopedClient(prisma)
            ? await prisma.$transaction(tx => detail(tx as unknown as CrmPrisma))
            : await detail(prisma);
          if (!data) {
            return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have read access to this record', requestId: request.id } });
          }
          return reply.send({ success: true, data });
        }
      );

      r.patch(
        '/accounts/:id',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = RecordAccountPatch.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          if (parsed.data.code !== undefined) throw new ValidationError('Issued account codes cannot be changed.');
          const authorize = async (db: CrmPrisma) => {
            await requireEditableInput(db, jwt.tenantId, 'account', jwt.roles ?? [], request.body);
            return guardRecordWrite(db, jwt, 'account', id, request.headers.authorization);
          };
          // Keep all guards and share one tenant binding on owner edits. Pin ownership
          // for these reads so a concurrent transfer cannot trigger HTTP inside the transaction.
          const local = isTenantScopedClient(prisma) &&
            resolveRecordScope(jwt.permissions ?? [], PERMISSIONS.ACCOUNTS.READ) === 'own'
            ? await prisma.$transaction(async tx => {
              const owned = await tx.account.findFirst({
                where: { id, tenantId: jwt.tenantId, ownerId: jwt.sub, deletedAt: null }, select: { id: true },
              });
              return owned ? authorize(tx as unknown as CrmPrisma) : undefined;
            }, { isolationLevel: 'RepeatableRead' })
            : undefined;
          const guard = local ?? await authorize(prisma);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          // Maker-checker: if a review process gates any edited field, divert the
          // whole change into a PendingChange and return 202 instead of writing.
          const review = await interceptForReview(prisma, {
            ifMatch: request.headers['if-match'],
            tenantId: jwt.tenantId,
            module: 'account',
            recordId: id,
            changes: parsed.data as Record<string, unknown>,
            submittedById: jwt.sub,
          });
          if (review) {
            return reply.code(202).send({ success: true, pendingChangeId: review.pendingChangeId, requiresReview: true });
          }
          const account = await customerRecords.update(engineContextFromJwt(request.id, jwt), {
            ifMatch: request.headers['if-match'],
            entityType: 'account',
            id,
            data: parsed.data as Record<string, unknown>,
          });
          const data = await maskFieldPermissions(prisma, jwt.tenantId, 'account', account as Record<string, unknown>, jwt.roles ?? []);
          return reply.send({ success: true, data });
        }
      );

      // Both names address the same source. Always enforce sharing, archive
      // eligibility, audit and recycling on the legacy company URL as well.
      for (const path of ['/accounts/:id', '/companies/:id']) r.delete(
        path,
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.DELETE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          // Data-governance guard (opt-in): record lock (423) → sharing write (403).
          const guard = await guardRecordWrite(prisma, jwt, 'account', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const data = await customerRecords.archive(engineContextFromJwt(request.id, jwt), { entityType: 'account', id });
          return reply.send({ success: true, data });
        }
      );

      r.patch(
        '/accounts/mass-update',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.UPDATE) },
        async (request, reply) => {
          const body = AccountMassUpdateSchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          // Data-governance guard (opt-in): skip locked/sharing-restricted records.
          const { allowed, skipped } = await partitionWritableRecords(prisma, jwt, 'account', body.ids, request.headers.authorization);
          const data = allowed.length
            ? await customerRecords.massUpdate(engineContextFromJwt(request.id, jwt), {
                entityType: 'account',
                ids: allowed,
                data: body.data,
              })
            : { count: 0 };
          return reply.send({ success: true, data: { ...data, skipped } });
        }
      );

      r.delete(
        '/accounts/mass-delete',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.DELETE) },
        async (request, reply) => {
          const body = MassIdsSchema.parse(request.body);
          const jwt = request.user as JwtPayload;
          // Data-governance guard (opt-in): skip locked/sharing-restricted records.
          const { allowed, skipped } = await partitionWritableRecords(prisma, jwt, 'account', body.ids, request.headers.authorization);
          const data = allowed.length
            ? await customerRecords.massArchive(engineContextFromJwt(request.id, jwt), {
                entityType: 'account',
                ids: allowed,
              })
            : { count: 0 };
          return reply.send({ success: true, data: { ...data, skipped } });
        }
      );

      r.post(
        '/accounts/:id/restore',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          // Data-governance guard (opt-in): record lock (423) → sharing write (403).
          const guard = await guardRecordWrite(prisma, jwt, 'account', id, request.headers.authorization, 'archived');
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const account = await customerRecords.restore(engineContextFromJwt(request.id, jwt), { entityType: 'account', id });
          return reply.send({ success: true, data: account });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
