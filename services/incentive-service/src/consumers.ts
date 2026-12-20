import type { ManagedConsumerHandle, NexusConsumer } from '@nexus/kafka';
import { TOPICS, startConsumerWithRetry } from '@nexus/kafka';
import type { createContestsService } from './services/contests.service.js';
import type { createBadgesService } from './services/badges.service.js';
import type { createMetricsService } from './services/metrics.service.js';
import type { createCommissionService } from './services/commission.service.js';
import { onWithTenant } from './consumers-tenant.js';

type Contests = ReturnType<typeof createContestsService>;
type Badges = ReturnType<typeof createBadgesService>;
type Metrics = ReturnType<typeof createMetricsService>;
type Commission = ReturnType<typeof createCommissionService>;

interface IncentiveEvent {
  type: string;
  tenantId: string;
  timestamp?: string;
  payload?: unknown;
}

function eventDay(event: IncentiveEvent): string {
  const ts = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
  const d = Number.isNaN(ts) ? new Date() : new Date(ts);
  return d.toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

/**
 * Run one event handler with full isolation: a failure (bad payload, DB down,
 * etc.) is logged and swallowed so it can neither crash the consumer loop nor
 * block sibling handlers. This is the "guard, log, continue" contract.
 */
async function guard(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    console.error(`[incentive] handler "${label}" failed:`, err instanceof Error ? err.message : err);
  }
}

/**
 * Registers the event-driven contest/badge handlers on an already-constructed
 * consumer. The caller owns subscribe()/start(); this only wires `.on(...)`.
 *
 * Events → contest metrics:
 *   deal.won          → DEALS_WON_COUNT (+1), DEALS_WON_REVENUE (+amount), NEW_LOGOS (+1)
 *   lead.converted    → LEADS_CONVERTED (+1)
 *   activity.completed→ ACTIVITIES_COMPLETED (+1)
 *
 * Events → badge counters (MetricCounter) then checkAndAward:
 *   lead.created      → LEADS_CREATED (cumulative)
 *   lead.converted    → LEADS_CONVERTED (cumulative)
 *   activity.created  → ACTIVITY_STREAK (consecutive-day)
 *   activity.completed→ ACTIVITIES_COMPLETED (cumulative)
 */
export function registerIncentiveConsumers(
  consumer: NexusConsumer,
  deps: { contests: Contests; badges: Badges; metrics: Metrics; commission: Commission },
): void {
  const { contests, badges, metrics, commission } = deps;

  const refresh = async (event: IncentiveEvent) => {
    const invoiceId = (event.payload as { invoiceId?: string })?.invoiceId;
    if (invoiceId) await commission.reconcileInvoice(event.tenantId, invoiceId);
  };
  onWithTenant(consumer, 'invoice.paid', refresh);
  onWithTenant(consumer, 'pdc.bounced', refresh);
  onWithTenant(consumer, 'deal.lost', async event => {
    if (event.payload?.dealId) await commission.reopenDeal(event.tenantId, event.payload.dealId, event.payload.dealVersion);
  });
  onWithTenant(consumer, 'deal.reopened', async event => {
    if (event.payload?.dealId) await commission.reopenDeal(event.tenantId, event.payload.dealId, event.payload.dealVersion);
  });

  // ── deal.won: keep legacy badge path AND drive contests + NEW_LOGOS ────────
  onWithTenant(consumer, 'deal.won', async (event) => {
    const e = event as unknown as IncentiveEvent;
    const payload = (e.payload ?? {}) as {
      ownerId?: string;
      dealVersion?: number;
      amountExact?: string;
      amount?: number | string;
      dealId?: string;
      id?: string;
      currency?: string;
      productId?: string;
      ownerRole?: string;
      marginAmount?: number | string;
      // Deal-team splits emitted by crm-service on won deals. Optional: absent on
      // legacy events / deals with no team → commission falls back to owner-100%.
      teamSplits?: Array<{
        userId?: string;
        role?: string;
        splitType?: string;
        splitPercent?: number | string;
      }>;
    };
    if (!e.tenantId || !payload.ownerId) return;
    const amount = Number(payload.amount ?? 0);

    // Commission: compute + persist a statement for the won deal. Idempotent
    // per [tenantId, dealId], so a replayed deal.won will not double-write.
    {
      const dealId = payload.dealId ?? payload.id;
      if (!dealId) return; // no deal identity → cannot make an idempotent statement
      const accepted = await commission.computeForWonDeal(e.tenantId, {
        dealId,
        dealVersion: payload.dealVersion,
        ownerId: payload.ownerId!,
        amount: payload.amountExact ?? payload.amount ?? 0,
        currency: payload.currency,
        productId: payload.productId,
        ownerRole: payload.ownerRole,
        marginAmount: payload.marginAmount,
        occurredAt: e.timestamp,
        // When present with ≥1 valid REVENUE split, commission is credited per
        // revenue-split member; otherwise the engine falls back to owner-100%.
        teamSplits: payload.teamSplits
          ?.filter((s): s is { userId: string; role?: string; splitType?: string; splitPercent?: number | string } =>
            typeof s?.userId === 'string',
          )
          .map((s) => ({
            userId: s.userId,
            role: s.role,
            splitType: s.splitType,
            splitPercent: s.splitPercent,
          })),
      });
      if (!accepted) return;
    }

    // Badge path. The legacy code passed a hardcoded count of 1 on every win,
    // so cumulative badges (deal_10 = gte 10) could never fire. Track a running
    // count so those award correctly; first_deal (gte 1) still awards on win 1.
    await guard('deal.won:badges', async () => {
      const totalWon = await metrics.increment(e.tenantId, payload.ownerId!, 'DEALS_WON_COUNT', 1);
      await badges.checkAndAward(e.tenantId, payload.ownerId!, 'DEALS_WON_COUNT', totalWon);
      // 'DEAL_VALUE' is the legacy metric key; 'DEALS_WON_REVENUE' matches the
      // seeded big_deal badge condition. Both are checked so neither regresses.
      await badges.checkAndAward(e.tenantId, payload.ownerId!, 'DEAL_VALUE', amount);
      await badges.checkAndAward(e.tenantId, payload.ownerId!, 'DEALS_WON_REVENUE', amount);
    });

    // Contest metrics.
    await guard('deal.won:contests', async () => {
      await contests.applyEvent(e.tenantId, 'DEALS_WON_COUNT', payload.ownerId!, 1);
      if (amount > 0) await contests.applyEvent(e.tenantId, 'DEALS_WON_REVENUE', payload.ownerId!, amount);
      await contests.applyEvent(e.tenantId, 'NEW_LOGOS', payload.ownerId!, 1);
    });
  });

  // ── deal.created: wired for completeness. There is no ContestMetric for
  // "deals created" today, so this is an intentional no-op placeholder; when
  // such a metric is added, incrementing it here is a one-line change.
  onWithTenant(consumer, 'deal.created', async () => {
    /* no-op: no matching contest metric yet */
  });

  // ── lead.created: cumulative counter → LEADS_CREATED badges ────────────────
  onWithTenant(consumer, 'lead.created', async (event) => {
    const e = event as unknown as IncentiveEvent;
    const payload = (e.payload ?? {}) as { ownerId?: string };
    if (!e.tenantId || !payload.ownerId) return;
    await guard('lead.created:badges', async () => {
      const total = await metrics.increment(e.tenantId, payload.ownerId!, 'LEADS_CREATED', 1);
      await badges.checkAndAward(e.tenantId, payload.ownerId!, 'LEADS_CREATED', total);
    });
  });

  // ── lead.converted: contest metric + cumulative counter → LEADS_CONVERTED ──
  onWithTenant(consumer, 'lead.converted', async (event) => {
    const e = event as unknown as IncentiveEvent;
    const payload = (e.payload ?? {}) as { ownerId?: string };
    if (!e.tenantId || !payload.ownerId) return;
    await guard('lead.converted:contests', async () => {
      await contests.applyEvent(e.tenantId, 'LEADS_CONVERTED', payload.ownerId!, 1);
    });
    await guard('lead.converted:badges', async () => {
      const total = await metrics.increment(e.tenantId, payload.ownerId!, 'LEADS_CONVERTED', 1);
      await badges.checkAndAward(e.tenantId, payload.ownerId!, 'LEADS_CONVERTED', total);
    });
  });

  // ── activity.created: consecutive-day streak → ACTIVITY_STREAK badges ──────
  onWithTenant(consumer, 'activity.created', async (event) => {
    const e = event as unknown as IncentiveEvent;
    const payload = (e.payload ?? {}) as { ownerId?: string };
    if (!e.tenantId || !payload.ownerId) return;
    await guard('activity.created:streak', async () => {
      const streak = await metrics.recordStreak(e.tenantId, payload.ownerId!, eventDay(e));
      await badges.checkAndAward(e.tenantId, payload.ownerId!, 'ACTIVITY_STREAK', streak);
    });
  });

  // ── activity.completed: contest metric + cumulative counter → badges ───────
  onWithTenant(consumer, 'activity.completed', async (event) => {
    const e = event as unknown as IncentiveEvent;
    const payload = (e.payload ?? {}) as { ownerId?: string };
    if (!e.tenantId || !payload.ownerId) return;
    await guard('activity.completed:contests', async () => {
      await contests.applyEvent(e.tenantId, 'ACTIVITIES_COMPLETED', payload.ownerId!, 1);
    });
    await guard('activity.completed:badges', async () => {
      const total = await metrics.increment(e.tenantId, payload.ownerId!, 'ACTIVITIES_COMPLETED', 1);
      await badges.checkAndAward(e.tenantId, payload.ownerId!, 'ACTIVITIES_COMPLETED', total);
    });
  });
}

/** Topics the incentive service must subscribe to for event-driven metrics. */
export const INCENTIVE_TOPICS = [TOPICS.DEALS, TOPICS.LEADS, TOPICS.ACTIVITIES, TOPICS.PAYMENTS] as const;

/**
 * Register the handlers, subscribe and start, in one place.
 *
 * This used to be split: the handlers here, the subscribe and start in src/index.ts. Every handler
 * has to run inside its event's tenant scope (see onWithTenant), and keeping the subscription in
 * the same file as the binding is what makes that visible: the file that subscribes is the file
 * that binds. Boot stays best-effort, as it was, so an unavailable Kafka cannot crash startup.
 */
export async function startIncentiveConsumers(
  consumer: NexusConsumer,
  deps: { contests: Contests; badges: Badges; metrics: Metrics; commission: Commission },
  log: {
    info?: (obj: unknown, msg?: string) => void;
    warn: (obj: unknown, msg?: string) => void;
    error?: (obj: unknown, msg?: string) => void;
  },
): Promise<ManagedConsumerHandle<NexusConsumer>> {
  registerIncentiveConsumers(consumer, deps);
  return startConsumerWithRetry({
    name: 'Incentive consumer',
    start: async () => {
      await consumer.subscribe([...INCENTIVE_TOPICS]);
      await consumer.start();
      return consumer;
    },
    log,
  });
}
