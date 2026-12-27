import { visibleReviews } from '../lib/review-visibility.js';
import { reviewedEdit, reviewEvents } from '../lib/review-events.js';
import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import { NexusError, PERMISSIONS, requirePermission, checkPermission, ValidationError } from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import { z } from 'zod';
import { UpdateDealSchema } from '@nexus/validation';
import { RecordAccountPatch, RecordContactPatch } from '../lib/record-patch.js';
import { submitForReview } from '../lib/review-process.js';
import { guardRecordWrite } from '../lib/record-write-guard.js';
import { requireEditableInput } from '../lib/write-guards.js';
import { eligibleLeadOwner } from '../lib/lead-assignee.js';
import type { CrmPrisma } from '../prisma.js';
import { createAccountsService } from '../services/accounts.service.js';
import { createContactsService } from '../services/contacts.service.js';
import { createDealsService } from '../services/deals.service.js';

const IdParam = z.object({ id: z.string().cuid() });

// Modules the review process (and the apply-on-approve path) supports.
const REVIEW_MODULES = ['account', 'contact', 'deal'] as const;
type ReviewModule = (typeof REVIEW_MODULES)[number];
const ReviewModuleEnum = z.enum(REVIEW_MODULES);

const MODULE_UPDATE_PERMISSION: Record<ReviewModule, string> = {
  account: PERMISSIONS.ACCOUNTS.UPDATE,
  contact: PERMISSIONS.CONTACTS.UPDATE,
  deal: PERMISSIONS.DEALS.UPDATE,
};

const ConfigBody = z.object({
  module: ReviewModuleEnum,
  fields: z.array(z.string().min(1).max(120)).min(1),
  isActive: z.boolean().optional(),
});

const ConfigPatchBody = z
  .object({
    fields: z.array(z.string().min(1).max(120)).min(1).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((b) => b.fields !== undefined || b.isActive !== undefined, {
    message: 'At least one of fields / isActive is required',
  });

const SubmitBody = z.object({
  module: ReviewModuleEnum,
  recordId: z.string().cuid(),
  changes: z.record(z.string(), z.unknown()),
});

const RejectBody = z.object({ comment: z.string().max(2000).optional() });
const ApproveBody = z.object({ comment: z.string().max(2000).optional() });

/**
 * `/api/v1/review/*` — maker-checker Review Process.
 *
 * Admins define, per module, which fields are review-gated (ReviewProcessConfig).
 * Edits to gated fields are diverted into a PENDING PendingChange (see
 * {@link interceptForReview}, wired into the account/contact/deal update routes,
 * and the explicit `POST /review/submit` here). A reviewer approves — which
 * applies the held change to the real record via the entity service — or rejects.
 */
export async function registerReviewRoutes(
  app: FastifyInstance,
  prisma: CrmPrisma,
  _producer: NexusProducer
): Promise<void> {
  async function applyApprovedChange(
    db: CrmPrisma, module: ReviewModule, recordId: string, changes: Record<string, unknown>,
    reviewer: JwtPayload, revision: Date, producer: NexusProducer,
  ) {
    const ifMatch = '"' + revision.toISOString() + '"';
    const actor = [reviewer.sub, reviewer.email, reviewer.roles, ifMatch] as const;
    switch (module) {
      case 'account':
        return createAccountsService(db, producer).updateAccount(
          reviewer.tenantId, recordId, changes as never, ...actor);
      case 'contact':
        return createContactsService(db, producer).updateContact(
          reviewer.tenantId, recordId, changes as never, ...actor);
      case 'deal':
        return createDealsService(db, producer).updateDeal(reviewer.tenantId, recordId, changes as never,
          { userId: reviewer.sub, userEmail: reviewer.email }, reviewer.roles, ifMatch);
    }
  }

  async function authorizeEdit(jwt: JwtPayload, module: ReviewModule, recordId: string,
    input: Record<string, unknown>, bearer?: string) {
    if (!checkPermission(jwt.permissions ?? [], MODULE_UPDATE_PERMISSION[module])) {
      throw new NexusError('FORBIDDEN', 'You do not have permission to edit this module.', 403);
    }
    const schema = module === 'account' ? RecordAccountPatch
      : module === 'contact' ? RecordContactPatch : UpdateDealSchema;
    const parsed = schema.strict().safeParse(input);
    if (!parsed.success || !Object.keys(parsed.data).length) {
      throw new ValidationError('Invalid review changes', parsed.success ? {} : parsed.error.flatten());
    }
    await requireEditableInput(prisma, jwt.tenantId, module, jwt.roles ?? [], input);
    const guard = await guardRecordWrite(prisma, jwt, module, recordId, bearer);
    if (!guard.ok) throw new NexusError(guard.code, guard.message, guard.status);
    if (module === 'deal' && parsed.data.ownerId) {
      const current = await prisma.deal.findFirst({
        where: { tenantId: jwt.tenantId, id: recordId, deletedAt: null }, select: { ownerId: true },
      });
      if (current?.ownerId !== parsed.data.ownerId &&
          !await eligibleLeadOwner(parsed.data.ownerId, jwt.sub, bearer, 'forDeal')) {
        throw new ValidationError('Choose an eligible deal owner.', {});
      }
    }
    return parsed.data as Record<string, unknown>;
  }

  await app.register(
    async (r) => {
      // ─── CONFIG ────────────────────────────────────────────────────────────
      r.get(
        '/review/config',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { module } = request.query as { module?: string };
          const rows = await prisma.reviewProcessConfig.findMany({
            where: { tenantId: jwt.tenantId, ...(module ? { module } : {}) },
            orderBy: { module: 'asc' },
          });
          return reply.send({ success: true, data: rows });
        }
      );

      r.post(
        '/review/config',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const parsed = ConfigBody.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const jwt = request.user as JwtPayload;
          const body = parsed.data;
          // One config per (tenant, module): upsert so re-saving is idempotent.
          const existing = await prisma.reviewProcessConfig.findFirst({
            where: { tenantId: jwt.tenantId, module: body.module },
          });
          const data = { fields: body.fields, isActive: body.isActive ?? true };
          const row = existing
            ? await prisma.reviewProcessConfig.update({ where: { id: existing.id }, data })
            : await prisma.reviewProcessConfig.create({ data: { tenantId: jwt.tenantId, module: body.module, ...data } });
          return reply.code(existing ? 200 : 201).send({ success: true, data: row });
        }
      );

      r.patch(
        '/review/config/:id',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = IdParam.parse(request.params);
          const parsed = ConfigPatchBody.safeParse(request.body);
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const existing = await prisma.reviewProcessConfig.findFirst({ where: { id, tenantId: jwt.tenantId } });
          if (!existing) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });
          const updated = await prisma.reviewProcessConfig.update({ where: { id }, data: parsed.data });
          return reply.send({ success: true, data: updated });
        }
      );

      r.delete(
        '/review/config/:id',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = IdParam.parse(request.params);
          const existing = await prisma.reviewProcessConfig.findFirst({ where: { id, tenantId: jwt.tenantId } });
          if (!existing) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });
          await prisma.reviewProcessConfig.delete({ where: { id } });
          return reply.send({ success: true });
        }
      );

      // ─── SUBMIT ────────────────────────────────────────────────────────────
      // Records a PendingChange directly (the explicit maker path). Gated by the
      // module's *:update permission — a submitter must be able to edit the module.
      r.post('/review/submit', async (request, reply) => {
        const parsed = SubmitBody.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const jwt = request.user as JwtPayload;
        const body = parsed.data;
        const changes = await authorizeEdit(jwt, body.module, body.recordId, body.changes, request.headers.authorization);
        const pending = await submitForReview(prisma, {
          tenantId: jwt.tenantId, module: body.module, recordId: body.recordId, submittedById: jwt.sub,
          changes, ifMatch: request.headers['if-match'],
        });
        return reply.code(201).send({ success: true, data: pending });
      });

      // ─── PENDING LIST ──────────────────────────────────────────────────────
      r.get(
        '/review/pending',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { module, status, before } = request.query as { module?: string; status?: string; before?: string };
          // A filtered page may contain no readable requests. Continue from
          // its timestamp boundary without exposing another user's review ID.
          if (before !== undefined && (typeof before !== 'string' || !/^[0-9]{1,14}[.][1-9][0-9]{0,7}$/.test(before))) {
            throw new ValidationError('Invalid review cursor', {});
          }
          const [millis, tied = 0] = before?.split('.').map(Number) ?? [];
          const rows = await prisma.pendingChange.findMany({
            where: {
              tenantId: jwt.tenantId,
              status: status === 'APPROVED' || status === 'REJECTED' ? status : 'PENDING',
              ...(module ? { module } : {}),
              ...(millis !== undefined && { createdAt: { lte: new Date(millis) } }),
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            skip: tied,
            take: 201,
          });
          const page = rows.slice(0, 200);
          const last = page.at(-1)?.createdAt.getTime();
          const nextCursor = rows.length > 200 && last !== undefined
            ? last + '.' + (page.filter(row => row.createdAt.getTime() === last).length + (millis === last ? tied : 0))
            : null;
          const data = await visibleReviews(prisma, jwt, page, request.headers.authorization);
          return reply.header('Cache-Control', 'private, no-store').send({ success: true, data, nextCursor });
        }
      );

      // ─── APPROVE ───────────────────────────────────────────────────────────
      r.post(
        '/review/:id/approve',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = IdParam.parse(request.params);
          const parsed = ApproveBody.safeParse(request.body ?? {});
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const pending = await prisma.pendingChange.findFirst({ where: { id, tenantId: jwt.tenantId } });
          if (!pending) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });
          const [view] = await visibleReviews(prisma, jwt, [pending], request.headers.authorization);
          if (!view) throw new NexusError('FORBIDDEN', 'This review is unavailable for your role.', 403);
          if (pending.status !== 'PENDING') {
            return reply.code(409).send({ success: false, error: { code: 'CONFLICT', message: `Already ${pending.status}`, requestId: request.id } });
          }

          if (!view.canReject) throw new NexusError('FORBIDDEN', 'You cannot decide this review.', 403);
          if (pending.submittedById === jwt.sub) {
            throw new NexusError('FORBIDDEN', 'Another reviewer must approve this change.', 403);
          }
          const revision = pending.baseRevision;
          if (!revision) {
            throw new NexusError('STALE_RECORD', 'This older review has no saved revision. Reject and resubmit it.', 412);
          }
          const module = ReviewModuleEnum.parse(pending.module);
          const changes = await authorizeEdit(jwt, module, pending.recordId,
            pending.changes as Record<string, unknown>, request.headers.authorization);
          const result = await prisma.$transaction(async tx => {
            // Claim the pending row first. Reject and concurrent approval use
            // the same predicate. Any failed business write rolls back the claim.
            const claim = await tx.pendingChange.updateMany({
              where: { id, tenantId: jwt.tenantId, status: 'PENDING' },
              data: { status: 'APPROVED', reviewedById: jwt.sub, reviewedAt: new Date(),
                reviewerComment: parsed.data.comment ?? null },
            });
            if (claim.count !== 1) throw new NexusError('CONFLICT', 'Already reviewed.', 409);
            // Owner handoff opens a callback transaction. Join the existing
            // tenant-bound transaction rather than committing independently.
            const db = new Proxy(tx, {
              get(target, key) {
                if (key === '$transaction') return (run: (client: typeof tx) => unknown) => run(tx);
                return Reflect.get(target, key);
              },
            }) as unknown as CrmPrisma;
            const recordId = pending.recordId;
            const events = reviewEvents(id, jwt.tenantId, recordId);
            await reviewedEdit.run({ tenantId: jwt.tenantId, module, recordId }, () =>
              applyApprovedChange(db, module, recordId, changes, jwt, revision, events.producer));
            if (events.messages.length) await tx.outboxMessage.createMany({ data: events.messages });
            return { pendingChange: { id, status: 'APPROVED' }, record: { id: recordId } };
          });
          return reply.send({ success: true, data: result });
        }
      );

      // ─── REJECT ────────────────────────────────────────────────────────────
      r.post(
        '/review/:id/reject',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = IdParam.parse(request.params);
          const parsed = RejectBody.safeParse(request.body ?? {});
          if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
          const pending = await prisma.pendingChange.findFirst({ where: { id, tenantId: jwt.tenantId } });
          if (!pending) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Not found', requestId: request.id } });
          const [view] = await visibleReviews(prisma, jwt, [pending], request.headers.authorization);
          if (!view) throw new NexusError('FORBIDDEN', 'This review is unavailable for your role.', 403);
          if (pending.status !== 'PENDING') {
            return reply.code(409).send({ success: false, error: { code: 'CONFLICT', message: `Already ${pending.status}`, requestId: request.id } });
          }
          if (!view.canReject) throw new NexusError('FORBIDDEN', 'You cannot decide this review.', 403);
          const decision = await prisma.pendingChange.updateMany({
            where: { id, tenantId: jwt.tenantId, status: 'PENDING' },
            data: {
              status: 'REJECTED',
              reviewedById: jwt.sub,
              reviewedAt: new Date(),
              reviewerComment: parsed.data.comment ?? null,
            },
          });
          if (decision.count !== 1) throw new NexusError('CONFLICT', 'Already reviewed.', 409);
          return reply.send({ success: true, data: { id, status: 'REJECTED' } });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
