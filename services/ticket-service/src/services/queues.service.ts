/**
 * Queue and routing-rule administration, plus the queue view agents work from.
 *
 * The engine itself lives in `lib/routing.ts`; this module owns the records it
 * reads and the load numbers the queue screen shows.
 */

import type { TicketPrisma } from '../prisma.js';

type Channel = 'EMAIL' | 'WEB' | 'PHONE' | 'CHAT' | 'API';
type Priority = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
type SupportLevelValue = 'BASIC' | 'STANDARD' | 'PREMIUM';
type QueueStrategyValue = 'MANUAL' | 'ROUND_ROBIN' | 'LEAST_BUSY';

const OPEN_STATUSES = ['NEW', 'OPEN', 'PENDING', 'ON_HOLD'] as const;

export interface QueueInput {
  name: string;
  description?: string | null;
  channel?: Channel | null;
  teamId?: string | null;
  memberIds?: string[];
  strategy?: QueueStrategyValue;
  capacity?: number | null;
  isDefault?: boolean;
  active?: boolean;
  position?: number;
}

export interface RoutingRuleInput {
  name: string;
  position?: number;
  active?: boolean;
  channel?: Channel | null;
  priority?: Priority | null;
  supportLevel?: SupportLevelValue | null;
  matchTags?: string[];
  subjectContains?: string | null;
  queueId: string;
}

export function createQueuesService(prisma: TicketPrisma) {
  /** Open ticket counts per queue, in one grouped query. */
  async function openCountsByQueue(tenantId: string): Promise<Map<string, number>> {
    const rows = await prisma.ticket.groupBy({
      by: ['queueId'],
      where: {
        tenantId,
        deletedAt: null,
        queueId: { not: null },
        status: { in: OPEN_STATUSES as unknown as never[] },
      },
      _count: { _all: true },
    });
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (row.queueId) counts.set(row.queueId, row._count._all);
    }
    return counts;
  }

  /** A queue row plus the load numbers every queue surface shows. */
  function withLoad<T extends { id: string; capacity: number | null }>(
    queue: T,
    counts: Map<string, number>
  ) {
    const open = counts.get(queue.id) ?? 0;
    return {
      ...queue,
      openTickets: open,
      members: (queue as unknown as { memberIds: string[] }).memberIds.length,
      capacityRemaining: queue.capacity === null ? null : Math.max(0, queue.capacity - open),
      atCapacity: queue.capacity !== null && open >= queue.capacity,
    };
  }

  return {
    /** Every queue with its current load, so the queue screen needs one call. */
    async listQueues(tenantId: string) {
      const [queues, counts] = await Promise.all([
        prisma.supportQueue.findMany({
          where: { tenantId },
          orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
        }),
        openCountsByQueue(tenantId),
      ]);
      return queues.map((queue) => withLoad(queue, counts));
    },

    async getQueue(tenantId: string, id: string) {
      const queue = await prisma.supportQueue.findFirst({ where: { tenantId, id } });
      if (!queue) return null;
      const counts = await openCountsByQueue(tenantId);
      return withLoad(queue, counts);
    },

    async createQueue(tenantId: string, input: QueueInput) {
      return prisma.$transaction(async (tx) => {
        // Only one default queue per tenant: a second default would make the
        // routing fallback ambiguous.
        if (input.isDefault) {
          await tx.supportQueue.updateMany({
            where: { tenantId, isDefault: true },
            data: { isDefault: false },
          });
        }
        return tx.supportQueue.create({
          data: {
            tenantId,
            name: input.name,
            description: input.description ?? null,
            channel: (input.channel ?? null) as never,
            teamId: input.teamId ?? null,
            memberIds: input.memberIds ?? [],
            strategy: (input.strategy ?? 'ROUND_ROBIN') as never,
            capacity: input.capacity ?? null,
            isDefault: input.isDefault ?? false,
            active: input.active ?? true,
            position: input.position ?? 0,
          },
        });
      });
    },

    async updateQueue(tenantId: string, id: string, patch: Partial<QueueInput>) {
      const existing = await prisma.supportQueue.findFirst({ where: { tenantId, id } });
      if (!existing) return null;
      return prisma.$transaction(async (tx) => {
        if (patch.isDefault) {
          await tx.supportQueue.updateMany({
            where: { tenantId, isDefault: true, id: { not: id } },
            data: { isDefault: false },
          });
        }
        return tx.supportQueue.update({
          where: { id },
          data: {
            name: patch.name,
            description: patch.description,
            channel: patch.channel as never,
            teamId: patch.teamId,
            memberIds: patch.memberIds,
            strategy: patch.strategy as never,
            capacity: patch.capacity,
            isDefault: patch.isDefault,
            active: patch.active,
            position: patch.position,
          },
        });
      });
    },

    /**
     * Delete a queue. Tickets keep their history, so the reference is cleared
     * rather than the delete failing on the foreign key; rules that pointed at
     * the queue go with it (they are meaningless without it).
     */
    async deleteQueue(tenantId: string, id: string) {
      const existing = await prisma.supportQueue.findFirst({ where: { tenantId, id } });
      if (!existing) return false;
      await prisma.$transaction(async (tx) => {
        await tx.routingRule.deleteMany({ where: { tenantId, queueId: id } });
        await tx.ticket.updateMany({ where: { tenantId, queueId: id }, data: { queueId: null } });
        await tx.supportQueue.delete({ where: { id } });
      });
      return true;
    },

    /** The queue's work list: what an agent sees when they open the queue. */
    async listQueueTickets(
      tenantId: string,
      queueId: string,
      options: { status?: string; assigneeId?: string; page: number; limit: number } = {
        page: 1,
        limit: 50,
      }
    ) {
      const queue = await prisma.supportQueue.findFirst({ where: { tenantId, id: queueId } });
      if (!queue) return null;
      const counts = await openCountsByQueue(tenantId);
      const where: Record<string, unknown> = { tenantId, queueId, deletedAt: null };
      if (options.status) where.status = options.status;
      if (options.assigneeId) where.assigneeId = options.assigneeId;
      const [rows, total] = await Promise.all([
        prisma.ticket.findMany({
          where,
          orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
          skip: (options.page - 1) * options.limit,
          take: options.limit,
        }),
        prisma.ticket.count({ where }),
      ]);
      return {
        queue: withLoad(queue, counts),
        data: rows,
        total,
        page: options.page,
        limit: options.limit,
      };
    },

    async listRules(tenantId: string) {
      return prisma.routingRule.findMany({
        where: { tenantId },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
        include: { queue: { select: { id: true, name: true, channel: true, strategy: true } } },
      });
    },

    async createRule(tenantId: string, input: RoutingRuleInput) {
      const queue = await prisma.supportQueue.findFirst({
        where: { tenantId, id: input.queueId },
        select: { id: true },
      });
      if (!queue) return null;
      return prisma.routingRule.create({
        data: {
          tenantId,
          name: input.name,
          position: input.position ?? 0,
          active: input.active ?? true,
          channel: (input.channel ?? null) as never,
          priority: (input.priority ?? null) as never,
          supportLevel: (input.supportLevel ?? null) as never,
          matchTags: input.matchTags ?? [],
          subjectContains: input.subjectContains ?? null,
          queueId: input.queueId,
        },
      });
    },

    async updateRule(tenantId: string, id: string, patch: Partial<RoutingRuleInput>) {
      const existing = await prisma.routingRule.findFirst({ where: { tenantId, id } });
      if (!existing) return null;
      if (patch.queueId) {
        const queue = await prisma.supportQueue.findFirst({
          where: { tenantId, id: patch.queueId },
          select: { id: true },
        });
        if (!queue) return null;
      }
      return prisma.routingRule.update({
        where: { id },
        data: {
          name: patch.name,
          position: patch.position,
          active: patch.active,
          channel: patch.channel as never,
          priority: patch.priority as never,
          supportLevel: patch.supportLevel as never,
          matchTags: patch.matchTags,
          subjectContains: patch.subjectContains,
          queueId: patch.queueId,
        },
      });
    },

    async deleteRule(tenantId: string, id: string) {
      const existing = await prisma.routingRule.findFirst({ where: { tenantId, id } });
      if (!existing) return false;
      await prisma.routingRule.delete({ where: { id } });
      return true;
    },
  };
}

export type QueuesService = ReturnType<typeof createQueuesService>;
