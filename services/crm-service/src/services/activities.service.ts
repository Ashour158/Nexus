import { activityVisibility } from '../lib/private-coaching.js';
import type { PaginatedResult } from '@nexus/shared-types';
import {
  NexusError,
  BusinessRuleError,
  NotFoundError,
} from '@nexus/service-utils';
import type {
  CreateActivityInput,
  UpdateActivityInput,
} from '@nexus/validation';
import { notifyTaskOwner, activityEventScope, recordActivityEvent } from '../lib/activity-events.js';
import { createHash } from 'node:crypto';
import type { NexusProducer } from '@nexus/kafka';
import { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';
import type { Activity } from '../../../../node_modules/.prisma/crm-client/index.js';
import type { CrmPrisma } from '../prisma.js';
import { toPaginatedResult } from '@nexus/shared-types';

// ─── Types ──────────────────────────────────────────────────────────────────

/** Filters accepted by `listActivities` (Section 34.3). */
export interface ActivityListFilters {
  dealId?: string;
  dealIds?: string[];
  nextPerDeal?: '1';
  contactId?: string;
  leadId?: string;
  accountId?: string;
  /** Polymorphic money-object link (QUOTE|INVOICE|ORDER|CONTRACT|CAMPAIGN). */
  entityType?: string;
  entityId?: string;
  ownerId?: string;
  priority?: Activity['priority'];
  q?: string;
  calendar?: boolean;
  type?:
    | 'CALL'
    | 'EMAIL'
    | 'MEETING'
    | 'TASK'
    | 'DEMO'
    | 'LUNCH'
    | 'CONFERENCE'
    | 'FOLLOW_UP'
    | 'PROPOSAL'
    | 'NEGOTIATION'
    | 'NOTE';
  status?:
    | 'OPEN'
    | 'PLANNED'
    | 'IN_PROGRESS'
    | 'COMPLETED'
    | 'CANCELLED'
    | 'DEFERRED';
  dueBefore?: string;
  dueAfter?: string;
  /** When true, only activities whose dueDate has passed and status NOT IN [DONE, CANCELLED]. */
  overdue?: boolean;
}

export interface ActivityListPagination {
  page: number;
  limit: number;
  sortBy?: 'createdAt' | 'updatedAt' | 'dueDate' | 'startDate';
  sortDir: 'asc' | 'desc';
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const visitEvidence = ['visitStart','visitArrival','visitDeparture','visitEnd','completionBrief'];

export function meetingAddresses(values: string[]): string[] {
  const unique = new Set(values.map(value => value.trim().toLowerCase()));
  if (unique.size > 500 || Array.from(unique).some(email =>
      email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new BusinessRuleError('Enter up to 500 valid attendee email addresses.');
  }
  return [...unique];
}

function scheduledMinutes(start: Date | null, end: Date | null): number | undefined {
  if (!end) return undefined;
  const minutes = start ? (end.getTime() - start.getTime()) / 60_000 : 0;
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 1440) {
    throw new BusinessRuleError('Schedule the meeting end after the start and within 24 hours.');
  }
  return Math.ceil(minutes);
}

function buildActivityWhere(
  tenantId: string,
  f: ActivityListFilters
): Prisma.ActivityWhereInput {
  const where: Prisma.ActivityWhereInput = { tenantId, deletedAt: null };
  if (f.priority) where.priority = f.priority;
  if (f.q) where.OR = [
    { subject: { contains: f.q, mode: 'insensitive' } },
    { description: { contains: f.q, mode: 'insensitive' } },
  ];
  if (f.dealId) where.dealId = f.dealId;
  if (f.dealIds) where.dealId = { in: f.dealIds };
  if (f.contactId) where.contactId = f.contactId;
  if (f.leadId) where.leadId = f.leadId;
  if (f.accountId) where.accountId = f.accountId;
  if (f.entityType) where.entityType = f.entityType;
  if (f.entityId) where.entityId = f.entityId;
  if (f.ownerId) where.ownerId = f.ownerId;
  if (f.type) where.type = f.type;
  if (f.status) where.status = f.status === 'OPEN' ? { notIn: ['COMPLETED', 'CANCELLED'] } : f.status;

  const range: Prisma.DateTimeFilter = {};
  if (f.dueBefore) range.lte = new Date(f.dueBefore);
  if (f.dueAfter) range.gte = new Date(f.dueAfter);
  if (f.overdue) {
    range.lt = new Date();
    if (!f.status) where.status = { notIn: ['COMPLETED', 'CANCELLED'] };
    if (f.status === 'COMPLETED' || f.status === 'CANCELLED') where.id = { in: [] };
  }
  if (Object.keys(range).length) {
    if (f.calendar) where.AND = [{ OR: [{ startDate: range }, { startDate: null, dueDate: range }] }];
    else where.dueDate = range;
  }

  return where;
}

function resolveSortField(
  s: ActivityListPagination['sortBy']
): keyof Prisma.ActivityOrderByWithRelationInput {
  switch (s) {
    case 'startDate':
    case 'updatedAt':
    case 'dueDate':
      return s;
    case 'createdAt':
    default:
      return 'createdAt';
  }
}

// ─── Service Factory ────────────────────────────────────────────────────────

/**
 * Activities service (Section 34.3). Tenant-scoped CRUD for the CRM
 * `Activity` model with lifecycle operations (`complete`, `reschedule`,
 * soft-delete) and per-entity (`deal`/`contact`/`lead`) feeds.
 *
 * Publishes the following Kafka events on `TOPICS.ACTIVITIES`:
 * - `activity.created` — on `createActivity`
 * - `activity.completed` — on `completeActivity`
 */
export function createActivitiesService(
  prisma: CrmPrisma,
  _producer: NexusProducer
) {
  async function loadOrThrow(tenantId: string, id: string): Promise<Activity> {
    const row = await prisma.activity.findFirst({ where: { id, tenantId } });
    if (!row) throw new NotFoundError('Activity', id);
    return row;
  }

  async function assertDealExists(tenantId: string, dealId: string) {
    const deal = await prisma.deal.findFirst({
      where: { id: dealId, tenantId },
      select: { id: true },
    });
    if (!deal) throw new NotFoundError('Deal', dealId);
  }

  async function assertContactExists(tenantId: string, contactId: string) {
    const c = await prisma.contact.findFirst({
      where: { id: contactId, tenantId },
      select: { id: true },
    });
    if (!c) throw new NotFoundError('Contact', contactId);
  }

  async function assertLeadExists(tenantId: string, leadId: string) {
    const l = await prisma.lead.findFirst({
      where: { id: leadId, tenantId },
      select: { id: true },
    });
    if (!l) throw new NotFoundError('Lead', leadId);
  }

  async function assertAccountExists(tenantId: string, accountId: string) {
    const a = await prisma.account.findFirst({
      where: { id: accountId, tenantId },
      select: { id: true },
    });
    if (!a) throw new NotFoundError('Account', accountId);
  }

  return {
    async listActivities(
      tenantId: string,
      filters: ActivityListFilters,
      pagination: ActivityListPagination,
      readable?: (rows: Activity[]) => Promise<Activity[]>,
      offset?: number
    ): Promise<PaginatedResult<Activity>> {
      const where = buildActivityWhere(tenantId, filters);
      const sortField = resolveSortField(pagination.sortBy);
      const orderBy: Prisma.ActivityOrderByWithRelationInput = {
        [sortField]: pagination.sortDir,
      };
      const { page, limit } = pagination;
      if (filters.nextPerDeal && filters.dealIds?.length) {
        // Rank *after* sharing checks so a hidden task never masks a visible one.
        const next = new Map<string, Activity>();
        const needed = new Set(filters.dealIds);
        for (let skip = 0; next.size < needed.size; skip += 500) {
          const batch = await prisma.activity.findMany({
            where: buildActivityWhere(tenantId, { ...filters, status: 'OPEN' }),
            skip, take: 500, orderBy: [{ dueDate: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
          });
          for (const item of readable ? await readable(batch) : batch) {
            if (item.dealId && item.subject && needed.has(item.dealId) && !next.has(item.dealId)) {
              next.set(item.dealId, item);
            }
          }
          if (batch.length < 500) break;
        }
        const start = (page - 1) * limit;
        return toPaginatedResult([...next.values()].slice(start, start + limit), next.size, page, limit);
      }
      // Sharing rules can depend on manual shares per record. Count readable
      // matches and fill the requested page in bounded batches, in stable order.
      if (readable) {
        const start = offset ?? (page - 1) * limit;
        let total = 0;
        const rows: Activity[] = [];
        for (let skip = 0; ; skip += 500) {
          const batch = await prisma.activity.findMany({ where, skip, take: 500, orderBy: [orderBy, { id: 'asc' }] });
          for (const row of await readable(batch)) {
            if (total >= start && rows.length < limit) rows.push(row);
            total++;
          }
          if (batch.length < 500) break;
        }
        return toPaginatedResult(rows, total, page, limit);
      }
      const [total, rows] = await Promise.all([
        prisma.activity.count({ where }),
        prisma.activity.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy,
        }),
      ]);
      return toPaginatedResult(rows, total, page, limit);
    },

    async getActivityById(tenantId: string, id: string): Promise<Activity> {
      const row = await loadOrThrow(tenantId, id);
      if (row.deletedAt) throw new NotFoundError('Activity', id);
      return row;
    },

    async createActivity(
      tenantId: string,
      data: CreateActivityInput | (Omit<CreateActivityInput, 'entityType'> & {
        entityType: 'COACHING'; entityId: string; type: 'TASK';
      }),
      requestId?: string,
      actorId?: string
    ): Promise<Activity> {
      if (data.customFields && visitEvidence.some(key => key in data.customFields)) {
        throw new BusinessRuleError('Record arrival and results only through check-in and completion.');
      }
      const meeting = data.type === 'MEETING';
      const minutes = meeting ? scheduledMinutes(data.startDate ? new Date(data.startDate) : null,
        data.endDate ? new Date(data.endDate) : null) : undefined;
      const attendees = meeting ? meetingAddresses(data.attendees ?? []) : data.attendees ?? [];
      if (data.customFields?.siteVisit === true && (!meeting || !data.location?.trim() || !minutes)) {
        throw new BusinessRuleError('A visit needs a site and a valid start and end within 24 hours.');
      }
      // Validate that any referenced parent belongs to the tenant.
      const checks: Promise<void>[] = [];
      if (data.dealId) checks.push(assertDealExists(tenantId, data.dealId));
      if (data.contactId) checks.push(assertContactExists(tenantId, data.contactId));
      if (data.leadId) checks.push(assertLeadExists(tenantId, data.leadId));
      if (data.accountId) checks.push(assertAccountExists(tenantId, data.accountId));
      await Promise.all(checks);

      const key = requestId && 'activity-create/' + data.ownerId + '/' + requestId;
      const fingerprint = createHash('sha256').update(JSON.stringify(data)).digest('hex');
      return activityEventScope.run(true, () => prisma.$transaction(async tx => {
        if (key) {
          const claim = await tx.idempotencyKey.createMany({
            data: [{ tenantId, key, statusCode: 201, response: {} }], skipDuplicates: true,
          });
          if (!claim.count) {
            const saved = await tx.idempotencyKey.findFirstOrThrow({ where: { tenantId, key } });
            const prior = saved.response as { activityId: string; fingerprint: string };
            if (prior.fingerprint !== fingerprint || !prior.activityId) {
              throw new BusinessRuleError('This request already saved a different activity.');
            }
            return tx.activity.findFirstOrThrow({ where: { tenantId, id: prior.activityId, ownerId: data.ownerId } });
          }
        }
        const created = await tx.activity.create({
          data: {
            tenantId,
            ownerId: data.ownerId,
            type: data.type,
            subject: data.subject,
            description: data.description ?? null,
            priority: data.priority,
            dueDate: data.dueDate ? new Date(data.dueDate) : null,
            startDate: data.startDate ? new Date(data.startDate) : null,
            endDate: data.endDate ? new Date(data.endDate) : null,
            duration: minutes ?? data.duration ?? null,
            dealId: data.dealId ?? null,
            contactId: data.contactId ?? null,
            leadId: data.leadId ?? null,
            accountId: data.accountId ?? null,
            entityType: data.entityType ?? null,
            entityId: data.entityId ?? null,
            location: data.location ?? null,
            videoLink: data.videoLink ?? null,
            recurrence: data.recurrence ?? null,
            attendees,
            reminderMinutes: data.reminderMinutes ?? null,
            customFields: data.customFields as Prisma.InputJsonValue,
          },
        });
        await recordActivityEvent(tx, created, 'activity.created');
        if (actorId && actorId !== created.ownerId) await notifyTaskOwner(tx, created);
        if (key) await tx.idempotencyKey.update({
          where: { tenantId_key: { tenantId, key } }, data: { response: { activityId: created.id, fingerprint } },
        });
        return created;
      }));
    },

    async updateActivity(
      tenantId: string,
      id: string,
      data: UpdateActivityInput & { ownerId?: string },
      ifMatch?: string,
    ): Promise<Activity> {
      const existing = await loadOrThrow(tenantId, id);
      if (existing.deletedAt) throw new NotFoundError('Activity', id);
      if (ifMatch !== undefined && ifMatch !== '"' + existing.updatedAt.toISOString() + '"') {
        throw new NexusError('STALE_ACTIVITY', 'This activity changed. Refresh before editing.', 412);
      }

      if (existing.entityType === 'COACHING' && (data.dealId || data.leadId || data.accountId || data.contactId ||
          (data.type && data.type !== 'TASK') || data.customFields || data.attendees?.length ||
          (data.ownerId !== undefined && data.ownerId !== existing.ownerId))) {
        throw new BusinessRuleError('Coaching tasks cannot be attached to a customer, reassigned or shared.');
      }
      if (data.dealId) await assertDealExists(tenantId, data.dealId);
      if (data.contactId) await assertContactExists(tenantId, data.contactId);
      if (data.leadId) await assertLeadExists(tenantId, data.leadId);
      if (data.accountId) await assertAccountExists(tenantId, data.accountId);

      if (data.outcome === 'CALLBACK_REQUESTED' && data.outcome !== existing.outcome) {
        throw new BusinessRuleError('Use task completion to schedule the requested callback.');
      }
      const updateData: Prisma.ActivityUpdateInput = {};
      if (data.type !== undefined) updateData.type = data.type;
      if (data.subject !== undefined) updateData.subject = data.subject;
      if (data.description !== undefined) updateData.description = data.description;
      if (data.status !== undefined) {
        updateData.status = data.status;
        if (data.status !== existing.status) {
          updateData.completedAt = data.status === 'COMPLETED' ? new Date() : null;
        }
      }
      if (data.priority !== undefined) updateData.priority = data.priority;
      if (data.dueDate !== undefined)
        updateData.dueDate = data.dueDate === null ? null : new Date(data.dueDate);
      if (data.startDate !== undefined)
        updateData.startDate =
          data.startDate === null ? null : new Date(data.startDate);
      if (data.endDate !== undefined)
        updateData.endDate = data.endDate === null ? null : new Date(data.endDate);
      if (data.duration !== undefined) updateData.duration = data.duration;
      if (data.ownerId !== undefined) updateData.ownerId = data.ownerId;
      if (data.outcome !== undefined) updateData.outcome = data.outcome;
      if (data.location !== undefined) updateData.location = data.location;
      if (data.videoLink !== undefined) updateData.videoLink = data.videoLink;
      if (data.recurrence !== undefined) updateData.recurrence = data.recurrence;
      const meeting = (data.type ?? existing.type) === 'MEETING';
      if (data.attendees !== undefined) updateData.attendees = meeting ? meetingAddresses(data.attendees) : data.attendees;
      const changedTime = data.startDate !== undefined || data.endDate !== undefined || data.duration !== undefined;
      if (meeting && changedTime) {
        const start = data.startDate === undefined ? existing.startDate : data.startDate ? new Date(data.startDate) : null;
        const end = data.endDate === undefined ? existing.endDate : data.endDate ? new Date(data.endDate) : null;
        const minutes = scheduledMinutes(start, end);
        if (minutes !== undefined) updateData.duration = minutes;
      }
      if (data.reminderMinutes !== undefined)
        updateData.reminderMinutes = data.reminderMinutes;
      if (data.dealId !== undefined)
        updateData.deal = data.dealId
          ? { connect: { id: data.dealId } }
          : { disconnect: true };
      if (data.contactId !== undefined)
        updateData.contact = data.contactId
          ? { connect: { id: data.contactId } }
          : { disconnect: true };
      if (data.leadId !== undefined)
        updateData.lead = data.leadId
          ? { connect: { id: data.leadId } }
          : { disconnect: true };
      if (data.accountId !== undefined)
        updateData.account = data.accountId
          ? { connect: { id: data.accountId } }
          : { disconnect: true };
      const details = (existing.customFields ?? {}) as Record<string, unknown>;
      if (details.siteVisit === true) {
        if (existing.status === 'COMPLETED' || existing.status === 'CANCELLED') {
          throw new BusinessRuleError('A closed visit cannot be edited or reopened.');
        }
        if ((data.type && data.type !== 'MEETING') || data.startDate === null || data.endDate === null ||
            (data.location !== undefined && !data.location?.trim())) {
          throw new BusinessRuleError('Keep the meeting type, site and schedule of the visit.');
        }
        if (details.visitStart && (changedTime || data.location !== undefined ||
          (data.ownerId && data.ownerId !== existing.ownerId) || (data.status && data.status !== 'IN_PROGRESS'))) {
          throw new BusinessRuleError('Complete the checked-in visit before changing its schedule, owner or location.');
        }
        if (data.status === 'COMPLETED' || data.outcome !== undefined) {
          throw new BusinessRuleError('Use visit completion to record the outcome.');
        }
        if (data.customFields !== undefined) {
          const incoming = data.customFields;
          const fields: Record<string, unknown> = {...details, ...incoming, siteVisit:true};
          for (const key of visitEvidence) {
            delete fields[key];
            if (key in details) fields[key] = details[key];
          }
          if (!details.visitStart && incoming.visitArrival !== undefined) {
            const arrival = incoming.visitArrival;
            if (data.status !== 'IN_PROGRESS' || typeof arrival !== 'string' || !arrival.trim() || arrival.length>350) {
              throw new BusinessRuleError('Check in to an open visit with a valid location.');
            }
            fields.visitStart = new Date().toISOString();
            fields.visitArrival = arrival.trim();
          }
          updateData.customFields = fields as Prisma.InputJsonValue;
        }
      } else if (data.customFields !== undefined) {
        if (data.customFields.siteVisit === true || visitEvidence.some(key => key in data.customFields! && data.customFields![key] !== details[key])) {
          throw new BusinessRuleError('Use visit check-in and activity completion to record evidence.');
        }
        updateData.customFields = { ...data.customFields,
          ...(typeof details.completionBrief === 'string' && { completionBrief: details.completionBrief }),
        } as Prisma.InputJsonValue;
      }

      return prisma.$transaction(async tx => {
        const updated = await tx.activity.update({ where: { id, tenantId, updatedAt: existing.updatedAt }, data: updateData });
        if (updated.ownerId !== existing.ownerId) await notifyTaskOwner(tx, updated);
        if (data.status === 'COMPLETED' && existing.status !== 'COMPLETED') {
          await recordActivityEvent(tx, updated, 'activity.completed');
        }
        return updated;
      });
    },

    /**
     * Soft-delete — sets `deletedAt` so audits and the activity
     * feed still reflect the row. Per spec we explicitly do not hard delete.
     */
    async deleteActivity(tenantId: string, id: string, ifMatch?: string): Promise<void> {
      const existing = await loadOrThrow(tenantId, id);
      if (ifMatch !== undefined && ifMatch !== '"' + existing.updatedAt.toISOString() + '"') {
        throw new NexusError('STALE_ACTIVITY', 'This activity changed. Refresh before editing.', 412);
      }
      if (existing.deletedAt) return;
      await prisma.activity.update({
        where: { id, tenantId, updatedAt: existing.updatedAt },
        data: { deletedAt: new Date() },
      });
    },

    async restoreActivity(tenantId: string, id: string, actorId?: string): Promise<Activity> {
      const result = await prisma.activity.updateMany({
        where: { id, tenantId, deletedAt: { not: null }, ...activityVisibility(actorId) },
        data: { deletedAt: null },
      });
      if (result.count === 0) throw new NotFoundError('Activity', id);
      return prisma.activity.findFirstOrThrow({ where: { id, tenantId } });
    },

    async completeActivity(
      tenantId: string,
      id: string,
      outcome: string,
      followUp?: { requestId: string; subject: string; dueDate: string; timeZone?: string },
      result?: {brief?:string;departure?:string}
    ): Promise<Activity> {
      const existing = await loadOrThrow(tenantId, id);
      if (outcome === 'CALLBACK_REQUESTED' && !followUp) {
        throw new BusinessRuleError('Schedule the requested callback when completing the task.');
      }
      const details = (existing.customFields ?? {}) as Record<string,unknown>;
      outcome = outcome.trim();
      if (!outcome) throw new BusinessRuleError('An activity result is required.');
      if (result?.departure && !details.visitStart) throw new BusinessRuleError('Check in before recording a departure.');
      if (result?.departure && details.siteVisit !== true) throw new BusinessRuleError('Only a visit has a check-out location.');
      if (details.siteVisit === true && (outcome === 'FULFILLED' || details.visitStart) && (!details.visitStart || !result?.departure?.trim())) {
        throw new BusinessRuleError('A fulfilled visit needs check-in and check-out details.');
      }
      const key = 'task-completion/' + id + '/' + followUp?.requestId;
      const fingerprint = followUp ? createHash('sha256').update(JSON.stringify([
        followUp.subject, new Date(followUp.dueDate).toISOString(), followUp.timeZone ?? null, outcome, ...(result ? [result.brief ?? null,result.departure ?? null] : []),
      ])).digest('hex') : '';
      function replay(saved: { response: Prisma.JsonValue } | null) {
        if (!saved) return false;
        const prior = saved.response as { fingerprint?: string } | null;
        if (prior?.fingerprint !== fingerprint) {
          throw new NexusError('FOLLOW_UP_CONFLICT', 'Check the existing follow-up in Tasks before changing the callback.', 409);
        }
        return true;
      }
      if (followUp && replay(await prisma.idempotencyKey.findFirst({ where: { tenantId, key } }))) return existing;
      // A committed retry may arrive after the callback time has passed.
      if (followUp && !(Date.parse(followUp.dueDate) > Date.now())) {
        throw new BusinessRuleError('Schedule the follow-up in the future.');
      }
      if (existing.status === 'COMPLETED') {
        throw new BusinessRuleError('Activity is already completed');
      }
      if (existing.status === 'CANCELLED') {
        throw new BusinessRuleError(
          'Activity has been cancelled and cannot be completed'
        );
      }

      const completedAt = new Date();
      const checkedIn = details.siteVisit === true && typeof details.visitStart === 'string' ? Date.parse(details.visitStart) : NaN;
      const patch = { ...(Number.isFinite(checkedIn) && {duration: Math.max(1, Math.ceil((completedAt.getTime() - checkedIn) / 60_000))}),
        status: 'COMPLETED' as const, outcome, completedAt, endDate: existing.endDate ?? completedAt,
        ...(result && {customFields:{...details,
          ...(result.brief && {completionBrief:result.brief}),
          ...(result.departure && {visitDeparture:result.departure,visitEnd:completedAt.toISOString()})
        } as Prisma.InputJsonValue}),
      };
      if (followUp) {
        // A follow-up and its source task must advance together. Check the
        // stored request identifier after a lost response or concurrent retry.
        const result = await activityEventScope.run(true, () => prisma.$transaction(async tx => {
          const change = await tx.activity.updateMany({
            where: { id, tenantId, status: existing.status, updatedAt: existing.updatedAt, deletedAt: null },
            data: patch,
          });
          if (!change.count) {
            if (replay(await tx.idempotencyKey.findFirst({ where: { tenantId, key } }))) return null;
            throw new BusinessRuleError('The source task changed. Refresh before completing.');
          }
          const next = await tx.activity.create({ data: {
            tenantId, ownerId: existing.ownerId, type: 'TASK', subject: followUp.subject,
            priority: existing.priority, dueDate: new Date(followUp.dueDate),
            leadId: existing.leadId, accountId: existing.accountId, contactId: existing.contactId,
            dealId: existing.dealId, entityType: existing.entityType, entityId: existing.entityId,
            customFields: { followUpOf: id, ...(followUp.timeZone ? { callbackZone: followUp.timeZone } : {}) },
          } });
          await tx.idempotencyKey.create({
            data: { tenantId, key, statusCode: 200, response: { activityId: id, followUpId: next.id, fingerprint } },
          });
          const completed = await tx.activity.findFirstOrThrow({ where: { tenantId, id } });
          await recordActivityEvent(tx, completed, 'activity.completed');
          await recordActivityEvent(tx, next, 'activity.created');
          return completed;
        }));
        return result ?? loadOrThrow(tenantId, id);
      }

      return prisma.$transaction(async tx => {
        const updated = await tx.activity.update({
          where: { id, tenantId, status: existing.status, updatedAt: existing.updatedAt, deletedAt: null },
          data: patch,
        });
        await recordActivityEvent(tx, updated, 'activity.completed');
        return updated;
      });
    },

    async rescheduleActivity(
      tenantId: string,
      id: string,
      newDueDate: string,
      ifMatch?: string,
    ): Promise<Activity> {
      const existing = await loadOrThrow(tenantId, id);
      if (existing.status === 'COMPLETED' || existing.status === 'CANCELLED') {
        throw new BusinessRuleError(
          `Cannot reschedule an activity in status ${existing.status}`
        );
      }
      const dueDate = new Date(newDueDate);
      // A lost response can be replayed after the requested time or version changed.
      if (existing.dueDate?.getTime() === dueDate.getTime()) return existing;
      if (ifMatch !== undefined && ifMatch !== '"' + existing.updatedAt.toISOString() + '"') {
        throw new NexusError('STALE_ACTIVITY', 'This activity changed. Refresh before editing.', 412);
      }
      if (!(dueDate.getTime() > Date.now())) throw new BusinessRuleError('Choose a future due date.');
      return prisma.$transaction(async tx => {
        const saved = await tx.activity.updateMany({
          where: { tenantId, id, updatedAt: existing.updatedAt, status: existing.status, deletedAt: null },
          data: { dueDate },
        });
        if (saved.count !== 1) throw new NexusError('STALE_ACTIVITY', 'Refresh before rescheduling.', 412);
        return tx.activity.findFirstOrThrow({ where: { tenantId, id } });
      });
    },

    async listActivitiesForDeal(
      tenantId: string,
      dealId: string,
      pagination: { page: number; limit: number }
    ): Promise<PaginatedResult<Activity>> {
      await assertDealExists(tenantId, dealId);
      const { page, limit } = pagination;
      const where: Prisma.ActivityWhereInput = { tenantId, dealId };
      const [total, rows] = await Promise.all([
        prisma.activity.count({ where }),
        prisma.activity.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      return toPaginatedResult(rows, total, page, limit);
    },

    async listActivitiesForContact(
      tenantId: string,
      contactId: string,
      pagination: { page: number; limit: number }
    ): Promise<PaginatedResult<Activity>> {
      await assertContactExists(tenantId, contactId);
      const { page, limit } = pagination;
      const where: Prisma.ActivityWhereInput = { tenantId, contactId };
      const [total, rows] = await Promise.all([
        prisma.activity.count({ where }),
        prisma.activity.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      return toPaginatedResult(rows, total, page, limit);
    },

    async listActivitiesForLead(
      tenantId: string,
      leadId: string,
      pagination: { page: number; limit: number }
    ): Promise<PaginatedResult<Activity>> {
      await assertLeadExists(tenantId, leadId);
      const { page, limit } = pagination;
      const where: Prisma.ActivityWhereInput = { tenantId, leadId };
      const [total, rows] = await Promise.all([
        prisma.activity.count({ where }),
        prisma.activity.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      return toPaginatedResult(rows, total, page, limit);
    },

    async getUpcomingActivities(
      tenantId: string,
      ownerId: string,
      daysAhead: number,
      opts: { limit?: number } = {}
    ): Promise<Activity[]> {
      const now = new Date();
      const cutoff = new Date(now.getTime() + daysAhead * 24 * 60 * 60 * 1000);
      const limit = Math.min(200, opts.limit ?? 50);
      return prisma.activity.findMany({
        where: {
          tenantId,
          ownerId,
          status: { in: ['PLANNED', 'IN_PROGRESS'] },
          dueDate: { gte: now, lte: cutoff },
        },
        orderBy: { dueDate: 'asc' },
        take: limit,
      });
    },
  };
}

export type ActivitiesService = ReturnType<typeof createActivitiesService>;
