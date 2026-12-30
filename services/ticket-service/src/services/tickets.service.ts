import { TOPICS, type NexusProducer } from '@nexus/kafka';
import { NexusError, BusinessRuleError, runInTenantScope } from '@nexus/service-utils';
import type { Ticket } from '../../../../node_modules/.prisma/ticket-client/index.js';
import type { TicketPrisma } from '../prisma.js';
import { canTransition, isReopen, type TicketStatus } from '../lib/state-machine.js';
import { computeDueDate, getBusinessHoursConfig, resumeDeadline } from '../lib/business-hours.js';
import { resolveRoute, type RoutingDecision } from '../lib/routing.js';
import { createServiceLedger } from './service-ledger.js';
import { createCsatService } from './csat.service.js';

/** Domain topic for ticket events (no CRM topic fits; use a dedicated one). */
export const TICKET_TOPIC = 'nexus.ticket.events';

type Priority = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
type Channel = 'EMAIL' | 'WEB' | 'PHONE' | 'CHAT' | 'API';
type SupportLevel = 'BASIC' | 'STANDARD' | 'PREMIUM';

/** Minutes-before-a-due-date a still-open ticket is flagged "at risk". */
const AT_RISK_MINS = Math.max(1, parseInt(process.env.SLA_AT_RISK_MINS ?? '60', 10) || 60);

/** Max tenants one sweep tick will examine; a tick costs at most this x PER_TENANT_LIMIT. */
const MAX_TENANTS_PER_TICK = Math.max(1, parseInt(process.env.SLA_SWEEP_MAX_TENANTS ?? '200', 10) || 200);
/** Max candidate tickets examined per tenant per tick. */
const PER_TENANT_LIMIT = 500;

export interface TicketListFilters {
  status?: TicketStatus;
  priority?: Priority;
  assigneeId?: string;
  accountId?: string;
  requesterContactId?: string;
  requesterEmail?: string;
  teamId?: string;
  search?: string;
  queueId?: string;
  page: number;
  limit: number;
}

export interface CreateTicketInput {
  subject: string;
  description?: string;
  priority?: Priority;
  type?: string;
  channel?: Channel;
  requesterContactId?: string;
  requesterEmail?: string;
  accountId?: string;
  assigneeId?: string;
  teamId?: string;
  tags?: string[];
  customFields?: Record<string, unknown>;
}

export interface EntitlementInput {
  accountId: string;
  name: string;
  supportLevel?: SupportLevel;
  startAt?: Date;
  endAt?: Date | null;
  remainingUnits?: number | null;
  isActive?: boolean;
}

/**
 * @param prisma    tenant-extended client (all request-scoped work).
 * @param _producer  Retained for compatibility. Delivery belongs to the outbox relay.
 * @param pinClient non-tenant-extended client used ONLY by the cross-tenant SLA
 *                  breach sweep; defaults to `prisma` so tests can pass one arg.
 */
export function createTicketsService(
  prisma: TicketPrisma,
  _producer: NexusProducer,
  pinClient: TicketPrisma = prisma
) {
  // CSAT capture needs the raw client for the public, token-keyed respond path.
  const csat = createCsatService(prisma, pinClient);

  // The relay owns delivery. A failed enqueue rolls back the ticket and its history.
  type OutboxWriter = Pick<TicketPrisma, 'outboxMessage'>;
  async function emit(tx: OutboxWriter, type: string, tenantId: string, payload: Record<string, unknown>) {
    const ticketId = String(payload.ticketId);
    await tx.outboxMessage.create({
      data: {
        topic: TICKET_TOPIC, tenantId, eventType: type, key: ticketId, aggregateId: ticketId,
        headers: { eventType: type, tenantId, source: 'ticket-service' },
        payload: JSON.parse(JSON.stringify(payload)),
      },
    });
  }

  /**
   * Fire a `notification.requested` event on the platform notifications topic —
   * the same contract workflow-service uses — so notification-service persists an
   * in-app row and fans out per the recipient's channel prefs.
   */
  async function requestNotification(
    tx: OutboxWriter,
    tenantId: string,
    recipientId: string,
    notificationType: string,
    title: string,
    body: string,
    entityId: string,
    metadata: Record<string, unknown> = {}
  ) {
    if (!recipientId) return;
    await tx.outboxMessage.create({
      data: {
        topic: TOPICS.NOTIFICATIONS, eventType: 'notification.requested', tenantId,
        key: entityId, aggregateId: entityId,
        headers: { eventType: 'notification.requested', tenantId, source: 'ticket-service' },
        payload: JSON.parse(JSON.stringify({
          channel: 'in_app',
          recipientId,
          notificationType,
          title,
          body,
          actionUrl: `/tickets/${entityId}`,
          entityType: 'ticket',
          entityId,
          metadata,
        })),
      },
    });
  }

  // Capture each deadline once, even if a reply or resolution beats the sweep.
  // All writers claim the same row version before appending history.
  function missed(t: Ticket, at: Date) {
    if (t.slaPausedAt || t.resolvedAt) return null;
    const firstResponseBreached = !t.firstResponseBreached && !t.firstRespondedAt &&
      !!t.firstResponseDueAt && t.firstResponseDueAt < at;
    const resolutionBreached = !t.resolutionBreached && !!t.resolutionDueAt && t.resolutionDueAt < at;
    if (!firstResponseBreached && !resolutionBreached) return null;
    const breachType = firstResponseBreached ? 'first_response' : 'resolution';
    const flags = { slaBreached: true, ...(firstResponseBreached && { firstResponseBreached }),
      ...(resolutionBreached && { resolutionBreached }) };
    return { ...t, breachType, firstResponseBreached, resolutionBreached, flags };
  }

  type Miss = NonNullable<ReturnType<typeof missed>>;
  async function recordMiss(tx: Pick<TicketPrisma, 'ticketEvent' | 'outboxMessage' | 'slaPolicy'>, t: Miss) {
    for (const [breachType, dueAt] of [
      ['first_response', t.firstResponseBreached && t.firstResponseDueAt],
      ['resolution', t.resolutionBreached && t.resolutionDueAt],
    ] as const) {
      if (dueAt) await tx.ticketEvent.create({
        data: { tenantId: t.tenantId, ticketId: t.id, type: 'sla_breached', actorId: null,
          data: { breachType, dueAt: dueAt.toISOString(), firstResponseBreached: t.firstResponseBreached, resolutionBreached: t.resolutionBreached } },
      });
    }
    const tenantId = t.tenantId;
    await emit(tx, 'ticket.sla.breached', tenantId, {
      ticketId: t.id,
      number: t.number,
      breachType: t.breachType,
      firstResponseBreached: t.firstResponseBreached,
      resolutionBreached: t.resolutionBreached,
      firstResponseDueAt: t.firstResponseDueAt,
      resolutionDueAt: t.resolutionDueAt,
      assigneeId: t.assigneeId,
    });
    // Unassigned tickets still belong to the owner of their SLA policy.
    const recipient = t.assigneeId || (t.slaPolicyId
      ? (await tx.slaPolicy.findFirst({where:{tenantId,id:t.slaPolicyId},select:{ownerId:true}}))?.ownerId
      : null);
    await requestNotification(tx,
      tenantId,
      recipient ?? '',
      'ticket.sla.breached',
      `SLA breached: ${t.number}`,
      `Ticket ${t.number} (${t.priority}) breached its ${t.breachType.replace('_', ' ')} SLA.`,
      t.id,
      { breachType: t.breachType, number: t.number, priority: t.priority }
    );
  }

  /** Append an immutable history row. */
  async function record(
    tx: TicketPrisma,
    tenantId: string,
    ticketId: string,
    type: string,
    actorId: string | undefined,
    data: Record<string, unknown> = {}
  ) {
    await tx.ticketEvent.create({
      data: { tenantId, ticketId, type, actorId: actorId ?? null, data: data as any },
    });
  }

  /**
   * Resolve the SLA policy governing a ticket, most-specific first:
   *   1. tier + priority   (e.g. PREMIUM + URGENT)
   *   2. tier only         (any priority for that tier)
   *   3. priority only     (tier-agnostic policy for that priority)
   *   4. tenant default
   * A higher entitlement tier therefore pulls a tighter policy when one exists.
   */
  async function resolveSlaPolicy(
    tenantId: string,
    priority: Priority,
    supportLevel: SupportLevel | null
  ) {
    if (supportLevel) {
      const tierPriority = await prisma.slaPolicy.findFirst({
        where: { tenantId, active: true, supportLevel: supportLevel as any, priority: priority as any },
        orderBy: { createdAt: 'asc' },
      });
      if (tierPriority) return tierPriority;
      const tierOnly = await prisma.slaPolicy.findFirst({
        where: { tenantId, active: true, supportLevel: supportLevel as any, priority: null },
        orderBy: { createdAt: 'asc' },
      });
      if (tierOnly) return tierOnly;
    }
    const byPriority = await prisma.slaPolicy.findFirst({
      where: { tenantId, active: true, supportLevel: null, priority: priority as any },
      orderBy: { createdAt: 'asc' },
    });
    if (byPriority) return byPriority;
    return prisma.slaPolicy.findFirst({
      where: { tenantId, active: true, isDefault: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** The account's current, in-window, active entitlement (if any). */
  async function resolveActiveEntitlement(tenantId: string, accountId: string | null) {
    if (!accountId) return null;
    const now = new Date();
    return prisma.entitlement.findFirst({
      where: {
        tenantId,
        accountId,
        isActive: true,
        startAt: { lte: now },
        OR: [{ endAt: null }, { endAt: { gte: now } }],
      },
      // Highest tier first (PREMIUM > STANDARD > BASIC), then freshest.
      orderBy: [{ supportLevel: 'desc' }, { startAt: 'desc' }],
    });
  }

  /** Compute first-response + resolution due dates from a policy (business-hours aware). */
  function dueDates(policy: { timeZone?: string | null; workingDays?: number[]; holidays?: string[]; firstResponseMins: number; resolutionMins: number; businessHoursOnly: boolean } | null, from: Date) {
    if (!policy) return { firstResponseDueAt: null as Date | null, resolutionDueAt: null as Date | null };
    const defaults = getBusinessHoursConfig();
    const calendar = {
      ...defaults,
      timeZone: policy.timeZone ?? undefined,
      holidays: policy.holidays,
      businessDays: policy.workingDays?.length ? new Set(policy.workingDays) : defaults.businessDays,
    };
    return {
      firstResponseDueAt: computeDueDate(from, policy.firstResponseMins, policy.businessHoursOnly, calendar),
      resolutionDueAt: computeDueDate(from, policy.resolutionMins, policy.businessHoursOnly, calendar),
    };
  }

  /** Format a per-tenant sequence integer into a display number (TKT-000123). */
  function formatNumber(seq: number): string {
    return `TKT-${String(seq).padStart(6, '0')}`;
  }

  /** True when a ticket has blown a still-open SLA target. */
  function computeBreached(t: {
    status: string;
    slaPausedAt?: Date | null;
    firstRespondedAt: Date | null;
    firstResponseDueAt: Date | null;
    resolvedAt: Date | null;
    resolutionDueAt: Date | null;
  }): boolean {
    if (t.slaPausedAt) return false;
    const now = Date.now();
    const frBreached =
      !!t.firstResponseDueAt && !t.firstRespondedAt && t.firstResponseDueAt.getTime() < now;
    const resBreached =
      !!t.resolutionDueAt &&
      !t.resolvedAt &&
      t.status !== 'RESOLVED' &&
      t.status !== 'CLOSED' &&
      t.resolutionDueAt.getTime() < now;
    return frBreached || resBreached;
  }

  return {
    ...createServiceLedger(prisma),

    async renewalRisk(tenantId: string, accountId: string) {
      // Probe all unresolved cases for the account, independently of pagination.
      // A paused clock cannot create a new SLA breach. An existing breach stands.
      const where = { tenantId, accountId, deletedAt: null, status: { notIn: ['RESOLVED', 'CLOSED'] as TicketStatus[] } };
      const now = new Date();
      const urgent = await prisma.ticket.findFirst({
        where: {
          ...where,
          OR: [
            { priority: { in: ['HIGH', 'URGENT'] } },
            { reopenCount: { gt: 0 } },
            { slaBreached: true },
            { slaPausedAt: null, firstRespondedAt: null, firstResponseDueAt: { lt: now } },
            { slaPausedAt: null, resolvedAt: null, resolutionDueAt: { lt: now } },
          ],
        },
        select: { status: true },
      });
      if (urgent) return 'ESCALATE' as const;
      const open = await prisma.ticket.findFirst({ where, select: { status: true } });
      return open ? 'REVIEW' as const : 'NO_OPEN_CASES' as const;
    },

    // Filter and rank the entire visible open queue before applying the page window.
    // The projection deliberately excludes requester details, body and private notes.
    async deadlineQueue(tenantId: string, page: number, limit: number) {
      type Row = Pick<Ticket, 'id' | 'subject' | 'status' | 'priority' | 'assigneeId' |
        'slaPausedAt' | 'firstRespondedAt' | 'firstResponseDueAt' | 'resolutionDueAt'> &
        { urgency: number; total: number; attention: number };
      const rows = await prisma.$queryRaw<Row[]>`
        WITH active AS (
          SELECT id, subject, status, priority, "assigneeId", "slaPausedAt", "firstRespondedAt",
            "firstResponseDueAt", "resolutionDueAt",
            CASE WHEN "slaPausedAt" IS NULL THEN
              LEAST(CASE WHEN "firstRespondedAt" IS NULL THEN "firstResponseDueAt" END, "resolutionDueAt")
            END AS deadline
          FROM "Ticket"
          WHERE "tenantId" = ${tenantId} AND "deletedAt" IS NULL AND status NOT IN ('CLOSED', 'RESOLVED')
        ), ranked AS (
          SELECT *, CASE
            WHEN "slaPausedAt" IS NOT NULL THEN 1
            WHEN deadline < CURRENT_TIMESTAMP AT TIME ZONE 'UTC' THEN 4
            WHEN "assigneeId" IS NULL OR priority = 'URGENT'
              OR deadline <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '1 hour' THEN 3
            WHEN priority = 'HIGH' THEN 2 ELSE 1 END AS urgency
          FROM active
        )
        SELECT *, (COUNT(*) OVER ())::int AS total,
          (COUNT(*) FILTER (WHERE urgency >= 3) OVER ())::int AS attention
        FROM ranked
        ORDER BY urgency DESC, deadline ASC NULLS LAST, id
        LIMIT ${limit} OFFSET ${(page - 1) * limit}`;
      const total = rows[0]?.total ?? 0;
      return { scope: 'tenant', total, attention: rows[0]?.attention ?? 0, page,
        nextPage: page * limit < total ? page + 1 : null,
        items: rows.map(({ total: _total, attention: _attention, ...item }) => item) };
    },

    async listTickets(tenantId: string, f: TicketListFilters) {
      const where: Record<string, unknown> = { tenantId, deletedAt: null };
      if (f.status) where.status = f.status;
      if (f.priority) where.priority = f.priority;
      if (f.assigneeId) where.assigneeId = f.assigneeId;
      if (f.accountId) where.accountId = f.accountId;
      if (f.requesterContactId) where.requesterContactId = f.requesterContactId;
      if (f.requesterEmail) where.requesterEmail = f.requesterEmail;
      if (f.teamId) where.teamId = f.teamId;
      if (f.queueId) where.queueId = f.queueId;
      if (f.search) {
        where.OR = [
          { subject: { contains: f.search, mode: 'insensitive' } },
          { description: { contains: f.search, mode: 'insensitive' } },
          { number: { contains: f.search, mode: 'insensitive' } },
        ];
      }
      const [rows, total] = await Promise.all([
        prisma.ticket.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip: (f.page - 1) * f.limit,
          take: f.limit,
        }),
        prisma.ticket.count({ where }),
      ]);
      const data = rows.map((t) => ({ ...t, slaBreached: t.slaBreached || computeBreached(t) }));
      return { data, total, page: f.page, limit: f.limit };
    },

    async getTicket(tenantId: string, id: string) {
      const t = await prisma.ticket.findFirst({ where: { tenantId, id, deletedAt: null } });
      if (!t) return null;
      return { ...t, slaBreached: t.slaBreached || computeBreached(t) };
    },

    async createTicket(tenantId: string, actorId: string | undefined, input: CreateTicketInput) {
      const priority = input.priority ?? 'MEDIUM';
      const accountId = input.accountId ?? null;
      // Resolve the account's support entitlement, then let its tier steer SLA
      // policy selection (PREMIUM accounts can pull a tighter policy).
      const entitlement = await resolveActiveEntitlement(tenantId, accountId);
      const supportLevel = (entitlement?.supportLevel ?? null) as SupportLevel | null;
      const policy = await resolveSlaPolicy(tenantId, priority, supportLevel);
      const now = new Date();
      const { firstResponseDueAt, resolutionDueAt } = dueDates(policy, now);

      // Omnichannel routing runs before the insert so the ticket is created
      // already sitting in its queue, with an owner when the queue's strategy
      // picks one. An explicit assignee on the request always wins over the
      // engine's choice; the queue is still recorded so the work is visible.
      const channel = (input.channel ?? 'WEB') as Channel;
      const ticket = await prisma.$transaction(async (tx) => {
        // Serialize the last-slot decision with the insert and rotation cursor.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'routing:'+tenantId}, 0))`;
        const routing = await resolveRoute(tx as unknown as TicketPrisma, tenantId, {
          channel,
          priority,
          supportLevel,
          tags: input.tags ?? [],
          subject: input.subject,
        });
        const routedAssignee = input.assigneeId ?? routing.assigneeId ?? null;
        // Atomic, gapless per-tenant sequence.
        const counter = await tx.ticketCounter.upsert({
          where: { tenantId },
          create: { tenantId, lastNumber: 1 },
          update: { lastNumber: { increment: 1 } },
        });
        const created = await tx.ticket.create({
          data: {
            tenantId,
            number: formatNumber(counter.lastNumber),
            subject: input.subject,
            description: input.description ?? null,
            priority: priority as any,
            type: input.type ?? null,
            channel: channel as any,
            requesterContactId: input.requesterContactId ?? null,
            requesterEmail: input.requesterEmail ?? null,
            accountId,
            assigneeId: routedAssignee,
            queueId: routing.queueId,
            teamId: input.teamId ?? null,
            slaPolicyId: policy?.id ?? null,
            entitlementId: entitlement?.id ?? null,
            supportLevel: supportLevel as any,
            firstResponseDueAt,
            resolutionDueAt,
            tags: input.tags ?? [],
            customFields: (input.customFields ?? {}) as any,
          },
        });
        await record(tx as any, tenantId, created.id, 'created', actorId, {
          number: created.number,
          priority,
          slaPolicyId: policy?.id ?? null,
          entitlementId: entitlement?.id ?? null,
          supportLevel,
        });
        if (routing.queueId) {
          await record(tx as any, tenantId, created.id, 'routed', actorId, {
            queueId: routing.queueId,
            assigneeId: routedAssignee,
            ruleId: routing.ruleId,
            reason: routing.reason,
            strategy: routing.strategy,
          });
          if (routedAssignee) {
            await tx.supportQueue.updateMany({
              where: { tenantId, id: routing.queueId },
              data: { lastAssigneeId: routedAssignee, lastAssignedAt: now },
            });
          }
        }
        if (routing.reason === 'capacity-exhausted') {
          await record(tx as any, tenantId, created.id, 'routed', actorId, { reason: routing.reason, ruleId: routing.ruleId });
        }
        await emit(tx, 'ticket.created', tenantId, {
          ticketId: created.id,
          number: created.number,
          priority: created.priority,
          assigneeId: created.assigneeId,
          accountId: created.accountId,
          slaPolicyId: created.slaPolicyId,
          entitlementId: created.entitlementId,
          supportLevel: created.supportLevel,
        });
        if (created.assigneeId) {
          await requestNotification(tx, tenantId, created.assigneeId, 'ticket.assigned', 'Ticket assigned to you',
            String(created.number), created.id);
        }
        if (routing.queueId) {
          await emit(tx, 'ticket.routed', tenantId, {
            ticketId: created.id,
            queueId: routing.queueId,
            assigneeId: routedAssignee,
            ruleId: routing.ruleId,
            reason: routing.reason,
          });
        }
        return created;
      });
      return ticket;
    },

    async updateTicket(
      tenantId: string,
      id: string,
      actorId: string | undefined,
      patch: Partial<{
        subject: string;
        description: string | null;
        priority: Priority;
        type: string | null;
        tags: string[];
        customFields: Record<string, unknown>;
        requesterContactId: string | null;
        requesterEmail: string | null;
        accountId: string | null;
      }>,
      checkLinks: (links: { accountId: string | null; requesterContactId: string | null }) => Promise<void>,
    ) {
      const existing = await prisma.ticket.findFirst({ where: { tenantId, id, deletedAt: null } });
      if (!existing) return null;

      // Verify the resulting pair, including the unchanged half of a partial edit.
      // The write below is conditional on this same ticket version.
      if (patch.accountId !== undefined || patch.requesterContactId !== undefined) {
        await checkLinks({
          accountId: patch.accountId === undefined ? existing.accountId : patch.accountId,
          requesterContactId: patch.requesterContactId === undefined ? existing.requesterContactId : patch.requesterContactId,
        });
      }

      // A priority change re-derives SLA targets from the matching policy,
      // honouring the ticket's already-stamped entitlement tier and keeping
      // due-date math business-hours aware. Never erase a missed deadline.
      const breach = missed(existing, new Date());
      let slaFields: Record<string, unknown> = {};
      if (patch.priority && patch.priority !== existing.priority) {
        const policy = await resolveSlaPolicy(
          tenantId,
          patch.priority,
          (existing.supportLevel ?? null) as SupportLevel | null
        );
        if (policy) {
          const { firstResponseDueAt, resolutionDueAt } = dueDates(policy, existing.createdAt);
          slaFields = {
            slaPolicyId: policy.id,
            ...(existing.firstRespondedAt || existing.firstResponseBreached || breach?.firstResponseBreached ? {} : { firstResponseDueAt }),
            ...(existing.resolvedAt || existing.resolutionBreached || breach?.resolutionBreached ? {} : { resolutionDueAt }),
          };
        }
      }

      const updated = await prisma.$transaction(async (tx) => {
        const t = await tx.ticket.update({
          where: { id, tenantId, updatedAt: existing.updatedAt },
          data: {
            ...breach?.flags,
            subject: patch.subject,
            description: patch.description,
            priority: patch.priority as any,
            type: patch.type,
            tags: patch.tags,
            customFields: patch.customFields as any,
            requesterContactId: patch.requesterContactId,
            requesterEmail: patch.requesterEmail,
            accountId: patch.accountId,
            ...slaFields,
          },
        });
        if (breach) await recordMiss(tx, breach);
        await record(tx as any, tenantId, id, 'updated', actorId, { fields: Object.keys(patch) });
        await emit(tx, 'ticket.updated', tenantId, { ticketId: id, fields: Object.keys(patch) });
        return t;
      });
      return updated;
    },

    async softDelete(tenantId: string, id: string, actorId: string | undefined) {
      return prisma.$transaction(async (tx) => {
        const res = await tx.ticket.updateMany({
          where: { tenantId, id, deletedAt: null },
          data: { deletedAt: new Date() },
        });
        if (res.count === 0) return false;
        await tx.ticketEvent.create({
          data: { tenantId, ticketId: id, type: 'deleted', actorId: actorId ?? null, data: {} },
        });
        await emit(tx, 'ticket.updated', tenantId, { ticketId: id, deleted: true });
        return true;
      });
    },

    async restore(tenantId: string, id: string, actorId: string | undefined) {
      return prisma.$transaction(async (tx) => {
        const res = await tx.ticket.updateMany({
          where: { tenantId, id, deletedAt: { not: null } },
          data: { deletedAt: null },
        });
        if (res.count === 0) return false;
        await tx.ticketEvent.create({
          data: { tenantId, ticketId: id, type: 'restored', actorId: actorId ?? null, data: {} },
        });
        await emit(tx, 'ticket.updated', tenantId, { ticketId: id, restored: true });
        return true;
      });
    },

    async assign(
      tenantId: string,
      id: string,
      actorId: string | undefined,
      target: { assigneeId?: string | null; teamId?: string | null; expectedUpdatedAt?: string }
    ) {
      const existing = await prisma.ticket.findFirst({ where: { tenantId, id, deletedAt: null } });
      if (!existing) return null;
      // `undefined` = leave untouched; explicit null/'' = clear (unassign).
      const nextAssignee =
        target.assigneeId !== undefined ? target.assigneeId || null : existing.assigneeId;
      const nextTeam = target.teamId !== undefined ? target.teamId || null : existing.teamId;
      const updated = await prisma.$transaction(async (tx) => {
        const t = await tx.ticket.update({
          where: { id, tenantId, deletedAt: null, updatedAt: target.expectedUpdatedAt ? new Date(target.expectedUpdatedAt) : existing.updatedAt },
          data: {
            assigneeId: nextAssignee,
            teamId: nextTeam,
          },
        }).catch((err: { code?: string }) => {
          if (err.code === 'P2025') throw new NexusError('CONFLICT', 'Ticket changed. Refresh and check the current owner before assigning.', 409);
          throw err;
        });
        await record(tx as any, tenantId, id, 'assigned', actorId, {
          previousAssigneeId: existing.assigneeId,
          assigneeId: nextAssignee,
          teamId: nextTeam,
        });
        await emit(tx, 'ticket.assigned', tenantId, {
          ticketId: id,
          assigneeId: t.assigneeId,
          teamId: t.teamId,
        });
        if (nextAssignee && nextAssignee !== existing.assigneeId) {
          await requestNotification(tx, tenantId, nextAssignee, 'ticket.assigned', 'Ticket assigned to you', String(existing.number), id);
        }
        return t;
      });
      return updated;
    },

    /**
     * Move a ticket to a queue (and owner) by hand, or re-run the routing
     * engine when no explicit queue is given. Used by the queue screen's
     * "route" action and by anything that changes a ticket's channel.
     */
    async routeTicket(
      tenantId: string,
      id: string,
      actorId: string | undefined,
      target: { queueId?: string | null; assigneeId?: string | null } = {}
    ) {
      const existing = await prisma.ticket.findFirst({ where: { tenantId, id, deletedAt: null } });
      if (!existing) return null;

      const result = await prisma.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'routing:'+tenantId}, 0))`;
        let decision: RoutingDecision;
        if (target.queueId) {
          const queue = await tx.supportQueue.findFirst({
            where: { tenantId, id: target.queueId, active: true },
          });
          if (!queue) return null;
          if (queue.capacity != null && await tx.ticket.count({
            where: { tenantId, queueId: queue.id, deletedAt: null, id: { not: id },
              status: { in: ['NEW','OPEN','PENDING','ON_HOLD'] } },
          }) >= queue.capacity) throw new BusinessRuleError('This queue is full. Choose another queue.');
          let assigneeId: string | null = target.assigneeId ?? null;
          if (assigneeId === null && queue.strategy !== 'MANUAL') {
            // Same rotation/least-busy rules as the automatic path.
            const rerouted = await resolveRoute(tx as unknown as TicketPrisma, tenantId, {
              channel: existing.channel as Channel,
              priority: existing.priority as Priority,
              supportLevel: (existing.supportLevel ?? null) as SupportLevel | null,
              tags: existing.tags,
              subject: existing.subject,
            }, id);
            assigneeId = rerouted.queueId === queue.id ? rerouted.assigneeId : null;
          }
          decision = {
            queueId: queue.id,
            assigneeId,
            ruleId: null,
            strategy: queue.strategy as RoutingDecision['strategy'],
            reason: 'rule',
          };
        } else {
          decision = await resolveRoute(tx as unknown as TicketPrisma, tenantId, {
            channel: existing.channel as Channel,
            priority: existing.priority as Priority,
            supportLevel: (existing.supportLevel ?? null) as SupportLevel | null,
            tags: existing.tags,
            subject: existing.subject,
          }, id);
        }

        const assigneeId = target.assigneeId ?? decision.assigneeId ?? null;
        const t = await tx.ticket.update({
          where: { id },
          data: { queueId: decision.queueId, assigneeId },
        });
        await record(tx as any, tenantId, id, 'routed', actorId, {
          queueId: decision.queueId,
          assigneeId,
          ruleId: decision.ruleId,
          reason: decision.reason,
          strategy: decision.strategy,
          manual: Boolean(target.queueId || target.assigneeId),
        });
        if (decision.queueId && assigneeId) {
          await tx.supportQueue.updateMany({
            where: { tenantId, id: decision.queueId },
            data: { lastAssigneeId: assigneeId, lastAssignedAt: new Date() },
          });
        }
        if (assigneeId && assigneeId !== existing.assigneeId) {
          await requestNotification(tx, tenantId, assigneeId, 'ticket.assigned', 'Ticket assigned to you', String(existing.number), id);
        }
        await emit(tx, 'ticket.routed', tenantId, {
          ticketId: id,
          queueId: decision.queueId,
          assigneeId,
          ruleId: decision.ruleId,
          reason: decision.reason,
          manual: Boolean(target.queueId || target.assigneeId),
        });
        return t;
      });
      return result;
    },

    /** Survey state for a ticket (the ticket screen's satisfaction panel). */
    async getCsat(tenantId: string, id: string) {
      const ticket = await prisma.ticket.findFirst({
        where: { tenantId, id, deletedAt: null },
        select: { id: true },
      });
      if (!ticket) return null;
      return csat.getSurveyForTicket(tenantId, id);
    },

    async transition(tenantId: string, id: string, actorId: string | undefined, to: TicketStatus,
      disposition?: 'ANSWERED' | 'DUPLICATE' | 'INVALID' | 'SELF_SERVICE', resolution?: string,
      expectedUpdatedAt?: string) {
      const existing = await prisma.ticket.findFirst({ where: { tenantId, id, deletedAt: null } });
      if (!existing) return null;
      const stale = () => new NexusError('CONFLICT', 'Ticket changed. Review the latest status and assignee before continuing.', 409);
      if (expectedUpdatedAt && Date.parse(expectedUpdatedAt) !== existing.updatedAt.getTime()) throw stale();
      const from = existing.status as TicketStatus;
      if (!canTransition(from, to)) {
        throw new BusinessRuleError(`Invalid ticket transition ${from} → ${to}`, {
          from,
          to,
        });
      }

      const completing = to === 'RESOLVED' || (to === 'CLOSED' && !existing.resolvedAt);
      if (completing) {
        if (!actorId || !existing.assigneeId?.trim()) throw new BusinessRuleError('Assign a resolver first.');
        if (!disposition || !resolution?.trim() || resolution.trim().length < 5) {
          throw new BusinessRuleError('Record the outcome and a resolution note.');
        }
        if (disposition === 'ANSWERED' && !existing.firstRespondedAt) {
          throw new BusinessRuleError('Save a public reply before resolving an answered request.');
        }
      }
      const reopen = isReopen(from, to);
      const now = new Date();
      const breach = missed(existing, now);
      const data: Record<string, unknown> = { status: to as any, ...breach?.flags };
      // PENDING means waiting on the customer. Internal ON_HOLD still counts.
      if (to === 'PENDING') data.slaPausedAt = now;
      if (existing.slaPausedAt && to !== 'PENDING') {
        const policy = existing.slaPolicyId
          ? await prisma.slaPolicy.findFirst({ where: { tenantId, id: existing.slaPolicyId } }) : null;
        const defaults = getBusinessHoursConfig();
        const calendar = {
          ...defaults, timeZone: policy?.timeZone ?? undefined, holidays: policy?.holidays,
          businessDays: policy?.workingDays?.length ? new Set(policy.workingDays) : defaults.businessDays,
        };
        const resume = (target: Date) => resumeDeadline(existing.slaPausedAt!, target, now,
          policy?.businessHoursOnly ?? false, calendar);
        data.slaPausedAt = null;
        if (!existing.firstRespondedAt && existing.firstResponseDueAt) data.firstResponseDueAt = resume(existing.firstResponseDueAt);
        if (!existing.resolvedAt && existing.resolutionDueAt) data.resolutionDueAt = resume(existing.resolutionDueAt);
      }
      if (reopen) {
        data.reopenCount = { increment: 1 };
        data.resolvedAt = null;
        data.closedAt = null;
      } else {
        if (to === 'RESOLVED') data.resolvedAt = now;
        if (to === 'CLOSED') {
          data.closedAt = now;
          if (!existing.resolvedAt) data.resolvedAt = now;
        }
      }

      // Only a serviced request is eligible for a satisfaction survey.
      let surveyToken: string | null = null;
      const updated = await prisma.$transaction(async (tx) => {
        if (reopen && existing.queueId) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'routing:'+tenantId}, 0))`;
          const queue = await tx.supportQueue.findFirst({
            where: { tenantId, id: existing.queueId, active: true },
          });
          if (!queue || (queue.capacity != null && await tx.ticket.count({
            where: { tenantId, queueId: existing.queueId, deletedAt: null, id: { not: id },
              status: { in: ['NEW','OPEN','PENDING','ON_HOLD'] } },
          }) >= queue.capacity)) {
            data.queueId = null;
            data.assigneeId = null;
            await record(tx as any, tenantId, id, 'routing_overflow', actorId, {
              previousQueueId: existing.queueId, reason: queue ? 'capacity-exhausted' : 'queue-unavailable',
            });
          }
        }
        const t = await tx.ticket.update({ where: { id, tenantId, deletedAt: null, updatedAt: existing.updatedAt }, data })
          .catch((err: {code?: string}) => {
            if (err.code === 'P2025') throw stale();
            throw err;
          });
        if (reopen) {
          await tx.csatSurvey.updateMany({
            where: { tenantId, ticketId: id, status: { in: ['PENDING', 'SENT'] } },
            data: { status: 'EXPIRED', expiresAt: now },
          });
        }
        if (breach) await recordMiss(tx, breach);
        await record(tx as any, tenantId, id, 'status_changed', actorId, { from, to, reopen,
          ...(completing ? { disposition, resolution, resolverId: actorId, assigneeId: existing.assigneeId } : {}),
        });
        if (completing && disposition === 'ANSWERED' && existing.firstRespondedAt) {
          const survey = await csat.createSurveyForResolvedTicket(
            tx as unknown as TicketPrisma,
            tenantId,
            { ticketId: id, requesterEmail: existing.requesterEmail ?? null, resolutionAssigneeId: t.assigneeId }
          );
          if (survey) {
            surveyToken = survey.token;
            await record(tx as any, tenantId, id, 'csat_requested', actorId, {
              surveyId: survey.id,
              deliverable: Boolean(survey.requesterEmail),
            });
          }
        }
        await emit(tx, 'ticket.status_changed', tenantId, { ticketId: id, from, to });
        if (surveyToken) {
          await emit(tx, 'ticket.csat.requested', tenantId, {
            ticketId: id,
            token: surveyToken,
            requesterEmail: existing.requesterEmail ?? null,
          });
        }
        if (reopen) await emit(tx, 'ticket.reopened', tenantId, { ticketId: id, reopenCount: t.reopenCount });
        if (to === 'RESOLVED') await emit(tx, 'ticket.resolved', tenantId, { ticketId: id });
        if (to === 'CLOSED') await emit(tx, 'ticket.closed', tenantId, { ticketId: id });
        return t;
      });
      return updated;
    },

    async listComments(tenantId: string, id: string, includeInternal: boolean) {
      const ticket = await prisma.ticket.findFirst({ where: { tenantId, id, deletedAt: null } });
      if (!ticket) return null;
      const comments = await prisma.ticketComment.findMany({
        where: { tenantId, ticketId: id, ...(includeInternal ? {} : { isInternal: false }) },
        orderBy: { createdAt: 'asc' },
      });
      return comments.map(comment => ({ ...comment, deliveryStatus: comment.isInternal ? null : 'saved' }));
    },

    async addComment(
      tenantId: string,
      id: string,
      authorId: string,
      body: string,
      isInternal: boolean,
      mentions: string[] = []
    ) {
      const ticket = await prisma.ticket.findFirst({ where: { tenantId, id, deletedAt: null } });
      if (!ticket) return null;

      let breach: Miss | null = null;
      const saved = await prisma.$transaction(async (tx) => {
        const comment = await tx.ticketComment.create({
          data: { tenantId, ticketId: id, authorId, body, isInternal },
        });
        // First public (agent) response stamps firstRespondedAt.
        const stampFirstResponse = !isInternal && !ticket.firstRespondedAt;
        if (stampFirstResponse) {
          breach = missed(ticket, comment.createdAt);
          const claim = await tx.ticket.updateMany({
            where: { id, tenantId, updatedAt: ticket.updatedAt, firstRespondedAt: null },
            data: { firstRespondedAt: comment.createdAt, ...breach?.flags },
          });
          if (claim?.count === 0) throw new BusinessRuleError('Ticket changed. Refresh before replying.');
          if (breach) await recordMiss(tx, breach);
        }
        await record(tx as any, tenantId, id, 'comment_added', authorId, {
          commentId: comment.id,
          isInternal,
        });
        if (isInternal) {
          for (const recipient of new Set(mentions)) {
            if (recipient !== authorId) await requestNotification(tx, tenantId, recipient, 'ticket.mentioned',
              'You were mentioned in a ticket', String(ticket.number), id);
          }
        }
        if (ticket.assigneeId && ticket.assigneeId !== authorId && !(isInternal && mentions.includes(ticket.assigneeId))) {
          await requestNotification(tx, tenantId, ticket.assigneeId, 'ticket.comment_added',
            isInternal ? 'New internal note on your ticket' : 'New reply on your ticket', String(ticket.number), id);
        }
        // Only public replies may trigger customer-facing automation. Publishing
        // metadata is not evidence that a delivery was queued or acknowledged.
        if (!isInternal) {
          await emit(tx, 'ticket.comment_added', tenantId, {
            ticketId: id, commentId: comment.id, isInternal: false,
          });
        }
        return comment;
      });
      return { ...saved, deliveryStatus: isInternal ? null : 'saved' };
    },

    async listHistory(tenantId: string, id: string) {
      const ticket = await prisma.ticket.findFirst({ where: { tenantId, id, deletedAt: null } });
      if (!ticket) return null;
      return prisma.ticketEvent.findMany({
        where: { tenantId, ticketId: id },
        orderBy: { createdAt: 'asc' },
      });
    },

    // ── SLA policy admin ──────────────────────────────────────────────────────
    async listPolicies(tenantId: string) {
      return prisma.slaPolicy.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } });
    },

    async createPolicy(
      tenantId: string,
      input: {
        ownerId?: string;
        timeZone?: string;
        workingDays?: number[];
        holidays?: string[];
        name: string;
        priority?: Priority | null;
        supportLevel?: SupportLevel | null;
        firstResponseMins: number;
        resolutionMins: number;
        businessHoursOnly?: boolean;
        isDefault?: boolean;
        active?: boolean;
      }
    ) {
      return prisma.$transaction(async (tx) => {
        if (input.resolutionMins < input.firstResponseMins) throw new BusinessRuleError('Resolution cannot precede first response.');
        if (input.isDefault) {
          await tx.slaPolicy.updateMany({ where: { tenantId, isDefault: true }, data: { isDefault: false } });
        }
        return tx.slaPolicy.create({
          data: {
            tenantId,
            name: input.name,
            priority: (input.priority ?? null) as any,
            supportLevel: (input.supportLevel ?? null) as any,
            firstResponseMins: input.firstResponseMins,
            resolutionMins: input.resolutionMins,
            ownerId: input.ownerId,
            timeZone: input.timeZone,
            workingDays: input.workingDays,
            holidays: input.holidays,
            businessHoursOnly: input.businessHoursOnly ?? false,
            isDefault: input.isDefault ?? false,
            active: input.active ?? true,
          },
        });
      });
    },

    async updatePolicy(
      tenantId: string,
      id: string,
      patch: Partial<{
        ownerId?: string;
        timeZone?: string;
        workingDays?: number[];
        holidays?: string[];
        name: string;
        priority: Priority | null;
        supportLevel: SupportLevel | null;
        firstResponseMins: number;
        resolutionMins: number;
        businessHoursOnly: boolean;
        isDefault: boolean;
        active: boolean;
      }>
    ) {
      const existing = await prisma.slaPolicy.findFirst({ where: { tenantId, id } });
      if (!existing) return null;
      return prisma.$transaction(async (tx) => {
        if ((patch.resolutionMins ?? existing.resolutionMins) < (patch.firstResponseMins ?? existing.firstResponseMins)) {
          throw new BusinessRuleError('Resolution cannot precede first response.');
        }
        if (patch.isDefault) {
          await tx.slaPolicy.updateMany({
            where: { tenantId, isDefault: true, NOT: { id } },
            data: { isDefault: false },
          });
        }
        return tx.slaPolicy.update({
          where: { id },
          data: {
            name: patch.name,
            priority: patch.priority as any,
            supportLevel: patch.supportLevel as any,
            firstResponseMins: patch.firstResponseMins,
            resolutionMins: patch.resolutionMins,
            ownerId: patch.ownerId,
            timeZone: patch.timeZone,
            workingDays: patch.workingDays,
            holidays: patch.holidays,
            businessHoursOnly: patch.businessHoursOnly,
            isDefault: patch.isDefault,
            active: patch.active,
          },
        });
      });
    },

    async deletePolicy(tenantId: string, id: string) {
      const res = await prisma.slaPolicy.deleteMany({ where: { tenantId, id } });
      return res.count > 0;
    },

    /**
     * SLA breach sweep. Scans open tickets whose first-response or resolution
     * target has elapsed while still unmet, ACROSS ALL TENANTS, marks them
     * breached (idempotent claim), records history, and fires two things per
     * newly-breached ticket:
     *   - a `ticket.sla.breached` domain event, and
     *   - a `notification.requested` escalation to the assignee (if any).
     *
     * Runs from a poller with NO tenant in AsyncLocalStorage, so it uses the RAW
     * (non-tenant-extended) client and pins every write with the row's own
     * `tenantId` — a tenant-scoped client would fail-closed here.
     */
    /**
     * Flag breached tickets, tenant by tenant.
     *
     * Before this, the scan carried no tenant predicate. Outside a bound request
     * nexus_current_tenant() returns NULL, so every tenant_isolation policy
     * matched nothing and the query returned 0 rows without raising anything: the
     * poller reported success having examined no ticket. The tenant list now comes
     * from nexus_active_tenants('Ticket') - the shared function in
     * infrastructure/postgres/migrations/20261210110000_tenant_functions.sql, which
     * superseded this service's zero-argument copy and takes the source table because the
     * sweep has to enumerate the tenants that can have rows in the table it scans - the one
     * deliberate cross-tenant read in this path, and it returns ids only.
     *
     * The unit of work is one tenant per transaction under one binding: candidate
     * read, the false->true claim and the ticketEvent row all run inside the same
     * transaction with the same tenant set, so they commit or roll back together.
     * Split apart, a claim could commit without its event and the event would be
     * lost for good, because the scan filters individual missed deadlines and the claim only
     * proceeds on the flip.
     *
     * Scoping is set once: runInTenantScope issues the RLS setting
     * (nexus_current_tenant()) for the connection, and every read and write below
     * runs inside that binding on the tenant-scoped client. This used to be set
     * twice, the second time through a service-local ALS that only the Prisma
     * extension read; the extension is gone, so that layer went with it rather than
     * staying as a comment claiming a filter that no longer runs.
     *
     * Cost per tick is bounded at MAX_TENANTS_PER_TICK x PER_TENANT_LIMIT, and the
     * tenant list is ordered so a large fleet is walked across ticks instead of
     * re-reading the same head. Timestamps compare as JS Dates through Prisma, so
     * no raw now() comparison is involved here.
     */
    async evaluateSlaBreaches(): Promise<number> {
      // The pin client, because this read happens before any tenant is known: it calls
      // the SECURITY DEFINER function rather than scanning a table unbound.
      const tenants = await pinClient.$queryRaw<Array<{ tenant_id: string }>>`
        SELECT tenant_id FROM nexus_active_tenants('Ticket') ORDER BY tenant_id LIMIT ${MAX_TENANTS_PER_TICK}
      `;

      let flagged = 0;
      for (const row of tenants) {
        const tenantId = row.tenant_id;
        const now = new Date();
        const flaggedHere: Miss[] = [];

        await runInTenantScope({ tenantId }, () =>
            prisma.$transaction(async (tx) => {
              const candidates = await tx.ticket.findMany({
                where: {
                  tenantId,
                  deletedAt: null,
                  slaPausedAt: null, status: { notIn: ['RESOLVED' as any, 'CLOSED' as any] },
                  OR: [
                    { firstResponseBreached: false, firstRespondedAt: null, firstResponseDueAt: { lt: now } },
                    { resolutionBreached: false, resolvedAt: null, resolutionDueAt: { lt: now } },
                  ],
                },
                take: PER_TENANT_LIMIT,
                orderBy: { createdAt: 'asc' },
              });

              for (const t of candidates) {
                const breach = missed(t, now);
                if (!breach) continue;
                const claim = await tx.ticket.updateMany({
                  where: { id: t.id, tenantId, slaPausedAt: null, updatedAt: t.updatedAt,
                    ...(breach.firstResponseBreached && { firstResponseBreached: false }),
                    ...(breach.resolutionBreached && { resolutionBreached: false }) },
                  data: breach.flags,
                });
                if (!claim.count) continue;
                await recordMiss(tx, breach);
                flaggedHere.push(breach);
              }
            })
        );


        flagged += flaggedHere.length;
      }
      return flagged;
    },

    /**
     * Queue view for the SLA dashboard.
     *   - `breached`: SLA already blown (flag set OR computed past-due).
     *   - `at_risk` : still within SLA but a due date lands inside AT_RISK_MINS.
     */
    async getSlaStatus(tenantId: string, kind: 'at_risk' | 'breached', limit = 100) {
      const now = new Date();
      if (kind === 'breached') {
        const rows = await prisma.ticket.findMany({
          where: {
            tenantId,
            deletedAt: null,
            slaPausedAt: null, status: { notIn: ['RESOLVED' as any, 'CLOSED' as any] },
            OR: [
              { slaBreached: true },
              { firstRespondedAt: null, firstResponseDueAt: { lt: now } },
              { resolvedAt: null, resolutionDueAt: { lt: now } },
            ],
          },
          orderBy: [{ priority: 'desc' }, { resolutionDueAt: 'asc' }],
          take: limit,
        });
        return rows.map((t) => ({ ...t, slaBreached: true }));
      }
      // at_risk: not yet breached, but a live due date is within the window.
      const soon = new Date(now.getTime() + AT_RISK_MINS * 60_000);
      const rows = await prisma.ticket.findMany({
        where: {
          tenantId,
          deletedAt: null,
          slaBreached: false,
          slaPausedAt: null, status: { notIn: ['RESOLVED' as any, 'CLOSED' as any] },
          OR: [
            { firstRespondedAt: null, firstResponseDueAt: { gte: now, lte: soon } },
            { resolvedAt: null, resolutionDueAt: { gte: now, lte: soon } },
          ],
        },
        orderBy: [{ priority: 'desc' }, { firstResponseDueAt: 'asc' }],
        take: limit,
      });
      return rows;
    },

    // ── Entitlements ──────────────────────────────────────────────────────────
    async listEntitlements(tenantId: string, accountId?: string) {
      return prisma.entitlement.findMany({
        where: { tenantId, ...(accountId ? { accountId } : {}) },
        orderBy: { createdAt: 'desc' },
      });
    },

    async getEntitlement(tenantId: string, id: string) {
      return prisma.entitlement.findFirst({ where: { tenantId, id } });
    },

    async createEntitlement(tenantId: string, input: EntitlementInput) {
      return prisma.entitlement.create({
        data: {
          tenantId,
          accountId: input.accountId,
          name: input.name,
          supportLevel: (input.supportLevel ?? 'STANDARD') as any,
          startAt: input.startAt ?? new Date(),
          endAt: input.endAt ?? null,
          remainingUnits: input.remainingUnits ?? null,
          isActive: input.isActive ?? true,
        },
      });
    },

    async updateEntitlement(
      tenantId: string,
      id: string,
      patch: Partial<{
        name: string;
        supportLevel: SupportLevel;
        startAt: Date;
        endAt: Date | null;
        remainingUnits: number | null;
        isActive: boolean;
      }>
    ) {
      const existing = await prisma.entitlement.findFirst({ where: { tenantId, id } });
      if (!existing) return null;
      return prisma.entitlement.update({
        where: { id },
        data: {
          name: patch.name,
          supportLevel: patch.supportLevel as any,
          startAt: patch.startAt,
          endAt: patch.endAt,
          remainingUnits: patch.remainingUnits,
          isActive: patch.isActive,
        },
      });
    },

    async deleteEntitlement(tenantId: string, id: string) {
      const res = await prisma.entitlement.deleteMany({ where: { tenantId, id } });
      return res.count > 0;
    },

    /**
     * Coverage check for an account: returns the active entitlement (if any) and
     * whether support is currently covered (active, in-window, units remaining).
     */
    async checkEntitlement(tenantId: string, accountId: string) {
      const entitlement = await resolveActiveEntitlement(tenantId, accountId);
      const covered =
        !!entitlement && (entitlement.remainingUnits === null || entitlement.remainingUnits > 0);
      return {
        accountId,
        covered,
        supportLevel: entitlement?.supportLevel ?? null,
        entitlement: entitlement ?? null,
      };
    },
  };
}

export type TicketsService = ReturnType<typeof createTicketsService>;
