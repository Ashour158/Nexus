import { checkLegacyRenewal, renewalAccountId } from '../lib/desk-renewal.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import {
  PERMISSIONS,
  requirePermission,
  resolveRecordScope,
  runInTenantScope,
  ValidationError,
  createHttpClient,
} from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import {
  ActivityListQuerySchema,
  CompleteActivitySchema,
  CreateActivitySchema,
  IdParamSchema,
  PaginationSchema,
  RescheduleActivitySchema,
  UpdateActivitySchema,
  UpcomingActivitiesQuerySchema,
} from '@nexus/validation';
import type { CrmPrisma } from '../prisma.js';

import { createActivitiesService } from '../services/activities.service.js';
import { canAccessRecord, filterReadableRecords, loadRecordForAccess } from '../lib/sharing.js';
import { parentSharingRefusal } from '../lib/record-sharing-guard.js';
import { resolveSubordinateIds } from '../lib/access-context.js';
import { isActiveActivityOwner } from '../lib/activity-owner.js';
import { guardRecordWrite } from '../lib/record-write-guard.js';

const flag = z.enum(['true', 'false']).transform(v => v === 'true').optional();
// Auth also issues imported directory keys. A valid key still requires
// self-ownership or an active tenant member and explicit reassignment access.
const activityOwner = z.string().max(128).regex(/^[a-zA-Z0-9_-]+$/);
const CreateOwnedActivitySchema = CreateActivitySchema.safeExtend({ ownerId: activityOwner });
const UpdateActivityWithOwnerSchema = UpdateActivitySchema.extend({ ownerId: activityOwner.optional() });
const ListQuery = ActivityListQuerySchema.extend({
  ownerId: activityOwner.optional(),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).optional(),
  status: z.enum(['PLANNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'DEFERRED', 'OPEN']).optional(),
  q: z.string().trim().max(200).optional(),
  dealIds: z.string().transform(value => value.split(',')).pipe(z.array(z.string().cuid()).min(1).max(100)).optional(),
  nextPerDeal: z.literal('1').optional(),
  calendar: flag,
  overdue: flag,
  sortBy: z.enum(['createdAt', 'updatedAt', 'dueDate']).optional(),
});
const CoachingTask = z.object({
  type: z.literal('TASK'), subject: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(5000), dueDate: z.string().datetime(),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']), ownerId: activityOwner,
  entityType: z.literal('COACHING'), entityId: activityOwner,
  customFields: z.object({ period: z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/), requestId: z.string().uuid() }),
}).strict();

const CallBody = z.object({
  requestId: z.string().uuid().optional(),
  contactId: z.string().cuid().optional(), leadId: z.string().cuid().optional(),
  dealId: z.string().cuid().optional(), accountId: z.string().cuid().optional(),
  direction: z.enum(['INBOUND', 'OUTBOUND']),
  durationSeconds: z.number().int().min(0).optional(),
  outcome: z.string().max(200).default('UNCONFIRMED'),
  recordingUrl: z.string().url().max(2000).optional(), notes: z.string().max(5000).optional(),
});

const DealParamsSchema = z.object({ dealId: z.string().cuid() });
const ContactParamsSchema = z.object({ contactId: z.string().cuid() });
const LeadParamsSchema = z.object({ leadId: z.string().cuid() });
const PublicMeetingSchema = z.object({
  bookingToken: z.string().min(1),
  subject: z.string().min(1),
  description: z.string().optional(),
  dueDate: z.string().datetime(),
  startDate: z.string().datetime(),
  endDate: z.string().datetime(),
  duration: z.number().int().positive().default(30),
  customerName: z.string().min(1),
  customerEmail: z.string().email(),
});

const authClient = createHttpClient({
  baseURL: process.env.AUTH_SERVICE_URL ?? 'http://localhost:3000',
});

/**
 * Registers the `/api/v1/activities/*` route family (Section 34.3).
 * Cross-entity feeds (`/deals/:dealId/activities` etc.) live here so the
 * handlers can share a single `activities` service instance.
 */

/**
 * Whether the caller may move an activity from one owner to another. Tenant-wide
 * update scope may assign anyone; team scope may only move work between people in
 * the caller's own subtree (themselves included); own scope may not reassign.
 */
export async function mayReassignActivity(
  jwt: Pick<JwtPayload, 'sub' | 'permissions'>, from: string, to: string, loadTeam: () => Promise<ReadonlySet<string>>,
): Promise<boolean> {
  const scope = resolveRecordScope(jwt.permissions ?? [], PERMISSIONS.ACTIVITIES.UPDATE);
  if (scope === 'all') return true;
  if (scope !== 'team') return false;
  const team = await loadTeam();
  const inTeam = (id: string) => id === jwt.sub || team.has(id);
  return inTeam(from) && inTeam(to);
}

export async function activityReader(prisma: CrmPrisma, jwt: JwtPayload, token?: string, ownerId?: string) {
  const team = await resolveSubordinateIds(jwt, token);
  const scope = resolveRecordScope(jwt.permissions ?? [], PERMISSIONS.ACTIVITIES.READ);
  // An unavailable subtree must not look like zero activity on an appraisal.
  if (ownerId && ownerId !== jwt.sub && scope !== 'all' && (scope !== 'team' || !team.has(ownerId))) {
    throw Object.assign(new Error('Activity owner unavailable'), { statusCode: 403 });
  }
  return (rows: Awaited<ReturnType<ReturnType<typeof createActivitiesService>['getActivityById']>>[]) => filterReadableRecords(
    prisma, jwt.tenantId, jwt, 'activity',
    rows.filter(row => scope === 'all' || (scope === 'team' && team.has(row.ownerId)) ||
      (scope !== null && row.ownerId === jwt.sub)), team
  );
}

export async function registerActivitiesRoutes(
  app: FastifyInstance,
  prisma: CrmPrisma,
  producer: NexusProducer
): Promise<void> {
  const activities = createActivitiesService(prisma, producer);
  /**
   * A new owner must be reachable under the caller's update scope: anyone for
   * `all`, the caller or their reporting team for `team` (both the current and
   * the new owner), and nobody else for `own`.
   */
  const mayReassign = (jwt: JwtPayload, from: string, to: string, token?: string) =>
    mayReassignActivity(jwt, from, to, () => resolveSubordinateIds(jwt, token));
  const visibleTo = (jwt: JwtPayload, token?: string, ownerId?: string) =>
    activityReader(prisma, jwt, token, ownerId);

  /**
   * Activities inherit their parent's access. An activity on a deal the caller
   * cannot read must not be readable through `/deals/:dealId/activities`, which
   * is the same leak as the list endpoint wearing a different URL.
   */
  const parentDenied = async (
    module: 'deal' | 'contact' | 'lead',
    id: string,
    jwt: JwtPayload,
    requestId: string,
    token?: string
  ) => {
    const parent = await loadRecordForAccess(prisma, jwt.tenantId, module, id);
    // Missing parent: let the service produce its own 404.
    if (!parent) return null;
    const allowed = await canAccessRecord(
      prisma, jwt.tenantId, jwt, module, parent, 'read',
      await resolveSubordinateIds(jwt, token)
    );
    if (allowed) return null;
    return { success: false, error: { code: 'FORBIDDEN', message: 'You do not have read access to this record', requestId } };
  };

  await app.register(
    async (r) => {
      // ─── LIST ─────────────────────────────────────────────────────────
      r.get(
        '/activities',
        { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          // Older imported staff IDs may not be UUIDs or CUIDs. Accept only the
          // signed-in user's own legacy key, without changing assignment rules.
          const parsed = ListQuery.extend({
            accountId: renewalAccountId.optional(),
            ownerId: activityOwner.or(z.literal(jwt.sub)).optional(),
          }).refine(input => !input.dealId || !input.dealIds, {
            message: 'Choose either dealId or dealIds.',
          }).safeParse(request.query);
          if (!parsed.success) {
            throw new ValidationError('Invalid query', parsed.error.flatten());
          }
          const q = parsed.data;
          if (q.accountId) await checkLegacyRenewal(prisma, request, q.accountId);
          // Record-level sharing: a list filtered by a parent record the caller
          // cannot read is the same leak as the tab, expressed as a list.
          const denied = await parentSharingRefusal(prisma, jwt, request.id, [['account', q.accountId], ['contact', q.contactId], ['deal', q.dealId], ['lead', q.leadId]], request.headers.authorization);
          if (denied) return reply.code(denied.status).send(denied.body);
          if (q.dealIds) {
            const ids = [...new Set(q.dealIds)];
            const deals = await prisma.deal.findMany({
              where: { tenantId: jwt.tenantId, id: { in: ids }, deletedAt: null },
              select: { id: true, ownerId: true, territoryId: true },
            });
            const accessible = await filterReadableRecords(prisma, jwt.tenantId, jwt, 'deal', deals,
              await resolveSubordinateIds(jwt, request.headers.authorization));
            if (accessible.length !== ids.length) {
              return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'One or more deals are unavailable.' } });
            }
          }
          const listed = await activities.listActivities(jwt.tenantId, q, q, await visibleTo(jwt, request.headers.authorization, q.ownerId));
          return reply.send({ success: true, data: listed });
        }
      );

      // ─── CREATE ─────────────────────────────────────────────────────────
      r.post(
        '/activities/public-meeting',
        async (request, reply) => {
          const body = PublicMeetingSchema.parse(request.body);
          const tokenRes = await authClient.get<{ success: boolean; data?: { id: string; tenantId: string } }>(
            `/api/v1/users/by-booking-token/${encodeURIComponent(body.bookingToken)}`
          );
          if (!tokenRes.success || !tokenRes.data) {
            return reply.code(401).send({ success: false, error: { code: 'INVALID_TOKEN', message: 'Invalid or expired booking token', requestId: request.id } });
          }
          const { tenantId, id } = tokenRes.data;
          const activity = await runInTenantScope({ tenantId, userId: id }, () => activities.createActivity(tenantId, {
            ownerId: id,
            type: 'MEETING',
            subject: body.subject,
            description: body.description,
            priority: 'NORMAL',
            dueDate: body.dueDate,
            startDate: body.startDate,
            endDate: body.endDate,
            duration: body.duration,
            customFields: {
              customerName: body.customerName,
              customerEmail: body.customerEmail,
              source: 'public_scheduler',
            },
          }));
          return reply.code(201).send({ success: true, data: activity });
        }
      );

      r.post(
        '/activities',
        { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.CREATE) },
        async (request, reply) => {
          if ((request.body as { entityType?: string })?.entityType === 'COACHING') {
            const input = CoachingTask.safeParse(request.body);
            if (!input.success) throw new ValidationError('Invalid coaching task', input.error.flatten());
            const jwt = request.user as JwtPayload;
            const { entityId, ownerId, customFields } = input.data;
            const grants = ['reports:read', 'deals:read'].map(key => resolveRecordScope(jwt.permissions ?? [], key));
            const allowed = ownerId === jwt.sub && grants.every(scope => scope === 'all' || scope === 'team') &&
              ((grants.every(scope => scope === 'all') && await prisma.user.findFirst({
                where: { id: entityId, tenantId: jwt.tenantId, isActive: true }, select: { id: true },
              })) || (await resolveSubordinateIds(jwt, request.headers.authorization)).has(entityId));
            if (!allowed) return reply.code(403).send({ success: false, error: 'Seller outside your team' });
            const activity = await activities.createActivity(jwt.tenantId, {
              ...input.data, customFields: { period: customFields.period, managerId: jwt.sub, repId: entityId },
            }, customFields.requestId);
            return reply.code(201).send({ success: true, data: activity });
          }
          const parsed = CreateOwnedActivitySchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const { accountId, contactId, dealId, leadId } = parsed.data;
          const denied = await parentSharingRefusal(prisma, jwt, request.id,
            [['account', accountId], ['contact', contactId], ['deal', dealId], ['lead', leadId]], request.headers.authorization);
          if (denied) return reply.code(denied.status).send(denied.body);
          const target = parsed.data.ownerId;
          if (target !== jwt.sub) {
            const token = request.headers.authorization;
            if (!token || !await mayReassign(jwt, jwt.sub, target, token) ||
                !await isActiveActivityOwner(authClient, jwt.tenantId, target, token)) {
              return reply.code(403).send({ success: false, error: {
                code: 'REASSIGN_FORBIDDEN', message: 'Choose an active member of your team.', requestId: request.id,
              } });
            }
          }
          const requestKey = z.string().uuid().optional().parse(request.headers['idempotency-key']);
          const activity = await activities.createActivity(jwt.tenantId, parsed.data,
            requestKey ? jwt.sub + '/' + requestKey : undefined, jwt.sub);
          return reply.code(201).send({ success: true, data: activity });
        }
      );

      r.post('/activities/call', { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.CREATE) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const body = CallBody.parse(request.body);
        const { contactId, leadId, dealId, accountId, direction, durationSeconds, outcome, recordingUrl, notes } = body;
        const denied = await parentSharingRefusal(prisma, jwt, request.id,
          [['account', accountId], ['contact', contactId], ['deal', dealId], ['lead', leadId]], request.headers.authorization);
        if (denied) return reply.code(denied.status).send(denied.body);
        const activity = await activities.createActivity(jwt.tenantId, {
          ownerId: jwt.sub, type: 'CALL', priority: 'NORMAL', contactId, leadId, accountId, dealId,
          subject: `${direction === 'INBOUND' ? 'Incoming' : 'Outgoing'} call`,
          description: notes,
          customFields: { direction, durationSeconds, outcome, recordingUrl },
        }, body.requestId);
        return reply.code(201).send({ success: true, data: activity });
      });

      r.get('/activities/calls', { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.READ) }, async (request, reply) => {
        const jwt = request.user as JwtPayload;
        const { contactId, leadId, dealId, accountId, limit, offset } = ListQuery.extend({
          offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(100).default(50),
        }).parse(request.query);
        const denied = await parentSharingRefusal(prisma, jwt, request.id,
          [['account', accountId], ['contact', contactId], ['deal', dealId], ['lead', leadId]], request.headers.authorization);
        if (denied) return reply.code(denied.status).send(denied.body);
        const { data: rows, total } = await activities.listActivities(jwt.tenantId,
          { contactId, leadId, dealId, accountId, type: 'CALL' }, { limit, page: 1, sortDir: 'desc' },
          await visibleTo(jwt, request.headers.authorization), offset);
        return reply.send({ success: true, data: { rows, total } });
      });

      // ─── UPCOMING ─────────────────────────────────────────────────────
      r.get(
        '/activities/upcoming',
        { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.READ) },
        async (request, reply) => {
          const parsed = UpcomingActivitiesQuerySchema.safeParse(request.query);
          if (!parsed.success) {
            throw new ValidationError('Invalid query', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const rows = await activities.getUpcomingActivities(jwt.tenantId, parsed.data.ownerId, parsed.data.daysAhead);
          return reply.send({ success: true, data: await (await visibleTo(jwt, request.headers.authorization))(rows) });
        }
      );

      // ─── READ ─────────────────────────────────────────────────────────
      r.get(
        '/activities/:id',
        { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.READ) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const row = await activities.getActivityById(jwt.tenantId, id);
          // Record-level sharing (fail-closed): deny read if not accessible.
          const allowed = await canAccessRecord(
            prisma, jwt.tenantId, jwt, 'activity', row as unknown as Record<string, unknown>, 'read',
            row.ownerId && row.ownerId !== jwt.sub
              ? await resolveSubordinateIds(jwt, request.headers.authorization)
              : undefined
          );
          if (!allowed) {
            return reply.code(403).send({ success: false, error: { code: 'FORBIDDEN', message: 'You do not have read access to this record', requestId: request.id } });
          }
          return reply.send({ success: true, data: row });
        }
      );

      // ─── UPDATE ─────────────────────────────────────────────────────────
      r.patch(
        '/activities/:id',
        { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = UpdateActivityWithOwnerSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          // Pin the record before sharing and team checks, including clients without If-Match.
          const target = parsed.data.ownerId;
          const snapshot = target === undefined ? null : await prisma.activity.findFirst({
            where: { id, tenantId: jwt.tenantId, deletedAt: null }, select: { ownerId: true, updatedAt: true },
          });
          // Record-level sharing + lock (fail-closed): record lock (423) → sharing (403).
          const guard = await guardRecordWrite(prisma, jwt, 'activity', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const { accountId, contactId, dealId, leadId } = parsed.data;
          const denied = await parentSharingRefusal(prisma, jwt, request.id,
            [['account', accountId], ['contact', contactId], ['deal', dealId], ['lead', leadId]], request.headers.authorization);
          if (denied) return reply.code(denied.status).send(denied.body);
          let version = request.headers['if-match'];
          if (target !== undefined) {
            if (!snapshot) return reply.code(404).send({ success: false, error: {
              code: 'NOT_FOUND', message: 'Activity not found.', requestId: request.id,
            } });
            const observed = '"' + snapshot.updatedAt.toISOString() + '"';
            if (version !== undefined && version !== observed) return reply.code(412).send({ success: false, error: {
              code: 'STALE_ACTIVITY', message: 'This activity changed. Refresh before editing.', requestId: request.id,
            } });
            version = observed;
            if (snapshot.ownerId !== target) {
              const token = request.headers.authorization;
              if (!token || !await mayReassign(jwt, snapshot.ownerId, target, token)) {
                return reply.code(403).send({ success: false, error: {
                  code: 'REASSIGN_FORBIDDEN', message: 'You can only assign tasks within your team.', requestId: request.id,
                } });
              }
              // CRM has no user FK. Validate even tenant-wide assignments through Auth.
              if (!await isActiveActivityOwner(authClient, jwt.tenantId, target, token)) {
                return reply.code(403).send({ success: false, error: {
                  code: 'REASSIGN_FORBIDDEN', message: 'Could not verify an active owner for this workspace.', requestId: request.id,
                } });
              }
            }
          }
          const row = await activities.updateActivity(jwt.tenantId, id, parsed.data, version);
          return reply.send({ success: true, data: row });
        }
      );

      // ─── DELETE (soft) ──────────────────────────────────────────────────
      r.delete(
        '/activities/:id',
        { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.DELETE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const guard = await guardRecordWrite(prisma, jwt, 'activity', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          await activities.deleteActivity(jwt.tenantId, id, request.headers['if-match']);
          return reply.send({ success: true, data: { id, deleted: true } });
        }
      );

      r.post(
        '/activities/:id/restore',
        { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const jwt = request.user as JwtPayload;
          const guard = await guardRecordWrite(prisma, jwt, 'activity', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const activity = await activities.restoreActivity(jwt.tenantId, id, jwt.sub);
          return reply.send({ success: true, data: activity });
        }
      );

      // ─── COMPLETE ───────────────────────────────────────────────────────
      r.post(
        '/activities/:id/complete',
        { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = CompleteActivitySchema.extend({
            brief: z.string().trim().min(1).max(2000).optional(),
            departure: z.string().trim().min(1).max(350).optional(),
            followUp: z.object({
              requestId: z.string().uuid(),
              subject: z.string().trim().min(1).max(200),
              dueDate: z.string().datetime(),
              timeZone: z.string().max(80).refine(zone => {
                try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; } catch { return false; }
              }).optional(),
            }).optional(),
          }).safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const guard = await guardRecordWrite(prisma, jwt, 'activity', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          if (parsed.data.followUp) {
            await requirePermission(PERMISSIONS.ACTIVITIES.CREATE)(request, reply);
            if (reply.sent) return;
          }
          const row = await activities.completeActivity(
            jwt.tenantId,
            id,
            parsed.data.outcome,
            parsed.data.followUp,
            parsed.data.brief || parsed.data.departure ? { brief:parsed.data.brief,departure:parsed.data.departure } : undefined
          );
          return reply.send({ success: true, data: row });
        }
      );

      // ─── RESCHEDULE ─────────────────────────────────────────────────────
      r.patch(
        '/activities/:id/reschedule',
        { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.UPDATE) },
        async (request, reply) => {
          const { id } = IdParamSchema.parse(request.params);
          const parsed = RescheduleActivitySchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const guard = await guardRecordWrite(prisma, jwt, 'activity', id, request.headers.authorization);
          if (!guard.ok) {
            return reply.code(guard.status).send({ success: false, error: { code: guard.code, message: guard.message, requestId: request.id } });
          }
          const row = await activities.rescheduleActivity(
            jwt.tenantId,
            id,
            parsed.data.dueDate,
            request.headers['if-match']
          );
          return reply.send({ success: true, data: row });
        }
      );

      // ─── ACTIVITIES FOR DEAL ──────────────────────────────────────────
      r.get(
        '/deals/:dealId/activities',
        { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.READ) },
        async (request, reply) => {
          const { dealId } = DealParamsSchema.parse(request.params);
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const denied = await parentDenied('deal', dealId, jwt, request.id, request.headers.authorization);
          if (denied) return reply.code(403).send(denied);
          const result = await activities.listActivities(jwt.tenantId, { dealId }, { page: q.page, limit: q.limit, sortDir: q.sortDir },
            await visibleTo(jwt, request.headers.authorization));
          return reply.send({ success: true, data: result });
        }
      );

      // ─── ACTIVITIES FOR CONTACT ───────────────────────────────────────
      r.get(
        '/contacts/:contactId/activities',
        { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.READ) },
        async (request, reply) => {
          const { contactId } = ContactParamsSchema.parse(request.params);
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const denied = await parentDenied('contact', contactId, jwt, request.id, request.headers.authorization);
          if (denied) return reply.code(403).send(denied);
          const result = await activities.listActivities(jwt.tenantId, { contactId }, { page: q.page, limit: q.limit, sortDir: q.sortDir },
            await visibleTo(jwt, request.headers.authorization));
          return reply.send({ success: true, data: result });
        }
      );

      // ─── ACTIVITIES FOR LEAD (local) ────────────────────────────────────
      r.get(
        '/leads/:leadId/activities',
        { preHandler: requirePermission(PERMISSIONS.ACTIVITIES.READ) },
        async (request, reply) => {
          const { leadId } = LeadParamsSchema.parse(request.params);
          const q = PaginationSchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const denied = await parentDenied('lead', leadId, jwt, request.id, request.headers.authorization);
          if (denied) return reply.code(403).send(denied);
          const result = await activities.listActivities(jwt.tenantId, { leadId }, { page: q.page, limit: q.limit, sortDir: q.sortDir },
            await visibleTo(jwt, request.headers.authorization));
          return reply.send({ success: true, data: result });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
