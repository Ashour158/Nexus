/**
 * Omnichannel routing.
 *
 * A ticket arrives on a channel (email, web, phone, chat, API) and has to land
 * in a queue with an owner. This module is the deterministic rule engine that
 * decides that, and it is deliberately boring: an ordered list of rules, first
 * match wins, and a default queue when nothing matches.
 *
 * WHY RULES AND NOT "SMART" ASSIGNMENT
 * The gap list calls for rule-based routing over channels, not a scoring model.
 * A rule set an admin can read top to bottom is debuggable at 3am on a launch
 * weekend; a scoring model is not. Every routing decision is recorded on the
 * ticket as a `routed` event with the rule id that fired, so "why is this in the
 * wrong queue" has an answer.
 *
 * MATCHING SEMANTICS (all conditions are AND, an unset condition is a wildcard):
 *   channel          exact channel match
 *   priority         exact priority match
 *   supportLevel     exact entitlement tier match
 *   matchTags        ticket must carry EVERY tag in the list
 *   subjectContains  case-insensitive substring of the subject
 * A rule with no conditions set is a catch-all for its queue.
 *
 * ASSIGNMENT SEMANTICS (per queue `strategy`):
 *   MANUAL       leave the ticket unassigned; agents pull from the queue.
 *   ROUND_ROBIN  next member after the queue's `lastAssigneeId`, wrapping.
 *   LEAST_BUSY   member with the fewest still-open tickets in that queue,
 *                ties broken by member order (stable, so tests are repeatable).
 */

import type { TicketPrisma } from '../prisma.js';

export type Channel = 'EMAIL' | 'WEB' | 'PHONE' | 'CHAT' | 'API';
export type Priority = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
export type SupportLevelValue = 'BASIC' | 'STANDARD' | 'PREMIUM';
export type QueueStrategyValue = 'MANUAL' | 'ROUND_ROBIN' | 'LEAST_BUSY';

export interface RoutingTicketFacts {
  channel: Channel;
  priority: Priority;
  supportLevel: SupportLevelValue | null;
  tags: string[];
  subject: string;
}

export interface RoutingRuleLike {
  id: string;
  position: number;
  channel: Channel | null;
  priority: Priority | null;
  supportLevel: SupportLevelValue | null;
  matchTags: string[];
  subjectContains: string | null;
  queueId: string;
}

export interface QueueLike {
  id: string;
  channel: Channel | null;
  strategy: QueueStrategyValue;
  memberIds: string[];
  lastAssigneeId: string | null;
  isDefault: boolean;
  capacity?: number | null;
  position: number;
}

/** True when every condition the rule declares holds for this ticket. */
export function ruleMatches(rule: RoutingRuleLike, ticket: RoutingTicketFacts): boolean {
  if (rule.channel && rule.channel !== ticket.channel) return false;
  if (rule.priority && rule.priority !== ticket.priority) return false;
  if (rule.supportLevel && rule.supportLevel !== ticket.supportLevel) return false;
  if (rule.matchTags.length > 0) {
    const ticketTags = new Set(ticket.tags ?? []);
    if (!rule.matchTags.every((tag) => ticketTags.has(tag))) return false;
  }
  if (rule.subjectContains) {
    const needle = rule.subjectContains.toLowerCase();
    if (!ticket.subject.toLowerCase().includes(needle)) return false;
  }
  return true;
}

/**
 * First matching rule in `position` order. The caller is responsible for
 * passing rules already sorted; the sort here makes that a belt-and-braces
 * guarantee rather than a comment.
 */
export function pickRule(
  rules: readonly RoutingRuleLike[],
  ticket: RoutingTicketFacts
): RoutingRuleLike | null {
  const ordered = [...rules].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  for (const rule of ordered) {
    if (ruleMatches(rule, ticket)) return rule;
  }
  return null;
}

/**
 * Queue fallback when no rule matched: an active queue pinned to the ticket's
 * channel wins over the tenant default, because a channel-specific queue is a
 * more deliberate statement of intent than "the default".
 */
export function pickFallbackQueue(
  queues: readonly QueueLike[],
  channel: Channel
): QueueLike | null {
  const active = [...queues].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const byChannel = active.find((q) => q.channel === channel);
  if (byChannel) return byChannel;
  return active.find((q) => q.isDefault) ?? null;
}

/**
 * Choose an owner inside a queue.
 *
 * @param members      eligible agent ids, in stable order
 * @param strategy     the queue's assignment strategy
 * @param lastAssignee the member who took the previous ticket (rotation cursor)
 * @param openCounts   still-open ticket count per member, for LEAST_BUSY
 */
export function pickAssignee(
  members: readonly string[],
  strategy: QueueStrategyValue,
  lastAssignee: string | null,
  openCounts: Readonly<Record<string, number>> = {}
): string | null {
  if (members.length === 0) return null;
  if (strategy === 'MANUAL') return null;

  if (strategy === 'ROUND_ROBIN') {
    if (!lastAssignee) return members[0] ?? null;
    const index = members.indexOf(lastAssignee);
    if (index === -1) return members[0] ?? null;
    return members[(index + 1) % members.length] ?? null;
  }

  // LEAST_BUSY: fewest open tickets, ties broken by member order.
  let best = members[0] ?? null;
  let bestCount = Number.POSITIVE_INFINITY;
  for (const member of members) {
    const count = openCounts[member] ?? 0;
    if (count < bestCount) {
      best = member;
      bestCount = count;
    }
  }
  return best;
}

export interface RoutingDecision {
  queueId: string | null;
  assigneeId: string | null;
  ruleId: string | null;
  strategy: QueueStrategyValue | null;
  /** How the queue was chosen, for the ticket history row. */
  reason: 'rule' | 'channel-queue' | 'default-queue' | 'no-queue' | 'overflow' | 'capacity-exhausted';
}

const OPEN_STATUSES = ['NEW', 'OPEN', 'PENDING', 'ON_HOLD'] as const;

/**
 * Resolve the routing decision for one ticket against the tenant's live
 * configuration. Reads only; the caller applies the result inside its own
 * transaction so the ticket row and its `routed` event commit together.
 */
export async function resolveRoute(
  prisma: TicketPrisma,
  tenantId: string,
  ticket: RoutingTicketFacts,
  excludeTicketId?: string
): Promise<RoutingDecision> {
  const [rules, queues] = await Promise.all([
    prisma.routingRule.findMany({
      where: { tenantId, active: true },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    }),
    prisma.supportQueue.findMany({
      where: { tenantId, active: true },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    }),
  ]);

  // A rule targeting a retired queue must not shadow the next eligible rule
  // or strand a ticket which could have reached the channel default.
  const activeQueues = new Set(queues.map(q => q.id));
  const rule = pickRule(rules.filter(r => activeQueues.has(r.queueId)) as unknown as RoutingRuleLike[], ticket);
  let queue = rule
    ? (queues.find((q) => q.id === rule.queueId) ?? null)
    : pickFallbackQueue(queues as unknown as QueueLike[], ticket.channel);

  if (!queue) {
    return { queueId: null, assigneeId: null, ruleId: rule?.id ?? null, strategy: null, reason: 'no-queue' };
  }

  let overflow = false;
  if ((queue as QueueLike).capacity != null) {
    const loaded = await prisma.ticket.groupBy({
      by: ['queueId'], where: { tenantId, deletedAt: null, status: { in: [...OPEN_STATUSES] },
        ...(excludeTicketId ? { id: { not: excludeTicketId } } : {}) }, _count: { _all: true },
    });
    const counts = new Map(loaded.map(row => [row.queueId, row._count._all]));
    const available = (q: QueueLike) => q.capacity == null || (counts.get(q.id) ?? 0) < q.capacity;
    if (!available(queue as QueueLike)) {
      overflow = true;
      queue = pickFallbackQueue(queues.filter(q => q.memberIds.length && available(q as QueueLike)) as QueueLike[], ticket.channel);
      if (!queue) return { queueId: null, assigneeId: null, ruleId: rule?.id ?? null,
        strategy: null, reason: 'capacity-exhausted' };
    }
  }
  const queueLike = queue as unknown as QueueLike;
  let openCounts: Record<string, number> = {};
  if (queueLike.strategy === 'LEAST_BUSY' && queueLike.memberIds.length > 0) {
    const grouped = await prisma.ticket.groupBy({
      by: ['assigneeId'],
      where: {
        tenantId,
        queueId: queue.id,
        deletedAt: null,
        status: { in: OPEN_STATUSES as unknown as never[] },
        assigneeId: { in: queueLike.memberIds },
        ...(excludeTicketId ? { id: { not: excludeTicketId } } : {}),
      },
      _count: { _all: true },
    });
    openCounts = {};
    for (const row of grouped) {
      if (row.assigneeId) openCounts[row.assigneeId] = row._count?._all ?? 0;
    }
  }

  const assigneeId = pickAssignee(
    queueLike.memberIds,
    queueLike.strategy,
    queueLike.lastAssigneeId,
    openCounts
  );

  return {
    queueId: queue.id,
    assigneeId,
    ruleId: rule?.id ?? null,
    strategy: queueLike.strategy,
    reason: overflow ? 'overflow' : rule ? 'rule' : queueLike.channel === ticket.channel ? 'channel-queue' : 'default-queue',
  };
}
