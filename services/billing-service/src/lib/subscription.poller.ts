import { runInTenantScope } from '@nexus/service-utils';
import { advancePeriod } from './billing-period.js';
import { NexusProducer, TOPICS } from '@nexus/kafka';
import type { BillingPrisma } from '../prisma.js';
import {
  billingCurrencies, aggregateUnbilledUsage,
  computeTax,
  money,
  resolveTaxRatePercent,
  toDecimal,
} from './billing-math.js';
import { attemptDunningCharge, getStripe } from './stripe.js';
import { collectibleInvoices, lockInvoice, lockSubscription, overdueWhere, reconcileDunning } from './settlement.js';

/**
 * Subscription lifecycle poller (COM-05): renewals + dunning.
 *
 * Renewal claims use optimistic updates. Dunning decisions share a subscription
 * lock with receipt and credit writers and commit events in the same transaction.
 * Renewal invoices carry a deterministic number (`SUB-<sub>-<periodEnd>`) so the
 * unique `[tenantId, number]` constraint makes re-invoicing a period a no-op.
 *
 * Each tick performs five passes:
 *   1. detectPastDue — ACTIVE subs with an overdue unpaid invoice → PAST_DUE.
 *   2. convertTrials — TRIALING subs whose trialEnd elapsed → ACTIVE + first
 *      (taxed) invoice, so trials actually start billing.
 *   3. renewals      — due periods with autoRenew → advance + invoice + emit.
 *   4. cancelAtPeriodEnd — due periods flagged to cancel → CANCELLED.
 *   5. dunning       — PAST_DUE subs → day 1/3/5/7 retries, then EXPIRE.
 *
 * Renewal AND trial-conversion invoices carry tenant tax via
 * `resolveTaxRatePercent` (see billing-math) so recurring revenue is never
 * invoiced tax-free. finance-service remains the canonical tax authority.
 *
 * Dunning performs a REAL payment retry (`stripe.invoices.pay()`) against the
 * customer's stored payment method when Stripe is enabled. Recovery requires
 * clearing all overdue balances for this subscription. When Stripe is unconfigured
 * (stub mode) the retry is event-only, exactly as before — no external call.
 */

interface LoggerLike {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

const noopLogger: LoggerLike = {
  info: (...a) => console.info('[billing.subscription-poller]', ...a),
  warn: (...a) => console.warn('[billing.subscription-poller]', ...a),
  error: (...a) => console.error('[billing.subscription-poller]', ...a),
};

const DEFAULT_INTERVAL_MS = Number(process.env.SUBSCRIPTION_POLLER_INTERVAL_MS ?? 60 * 60 * 1000); // hourly
const MAX_PER_TICK = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

// Dunning retry schedule: days after entering PAST_DUE at which retries fire.
// After the last attempt elapses, the subscription is expired.
const DUNNING_RETRY_DAYS = [1, 3, 5, 7];

function periodStamp(d: Date): string {
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

export interface PollerCounts {
  pastDue: number;
  trialsConverted: number;
  renewed: number;
  cancelled: number;
  dunningRetries: number;
  expired: number;
}

export interface SubscriptionPoller {
  stop(): void;
  runOnce(): Promise<PollerCounts>;
}

// ─── Pass 1: detect overdue invoices → PAST_DUE ─────────────────────────────────
async function detectPastDue(
  prisma: BillingPrisma,
  log: LoggerLike,
  now: Date,
  tenantId: string
): Promise<number> {
  const overdue = await prisma.invoice.findMany({
    where: {
      ...overdueWhere(tenantId, now),
      subscription: { is: { tenantId, status: { in: ['ACTIVE', 'TRIALING'] }, deletedAt: null } },
    },
    select: { subscriptionId: true },
    distinct: ['subscriptionId'],
    take: MAX_PER_TICK,
  });

  let count = 0;
  for (const { subscriptionId } of overdue) {
    if (!subscriptionId) continue;
    try {
      const committed = await prisma.$transaction(async tx => {
        const sub = await lockSubscription(tx, tenantId, subscriptionId);
        if (!sub || !['ACTIVE', 'TRIALING'].includes(sub.status)) return false;
        const [due] = await collectibleInvoices(tx, tenantId, subscriptionId, now);
        if (!due) return false;
        const invoiceId = due.invoice.id;
        await tx.subscription.update({
          where: { tenantId, id: subscriptionId, status: sub.status },
          data: { status: 'PAST_DUE', preDunningStatus: sub.status, pastDueSince: now,
            dunningAttempts: 0, lastDunningAt: null, dunningExpiredAt: null },
        });
        await tx.invoice.updateMany({
          where: { tenantId, id: invoiceId, status: 'OPEN' }, data: { status: 'PAST_DUE' },
        });
        await tx.outboxMessage.create({ data: {
          tenantId, topic: TOPICS.PAYMENTS, key: subscriptionId, aggregateId: subscriptionId,
          eventType: 'subscription.past_due',
          headers: { tenantId, eventType: 'subscription.past_due', source: 'billing-service' },
          payload: { tenantId, subscriptionId, invoiceId, outstanding: due.balance.outstanding },
        } });
        return true;
      });
      if (committed) count++;
    } catch (err) {
      log.warn({ err, subscriptionId }, 'detectPastDue: skipping subscription');
    }
  }
  return count;
}

// Minimal shape the invoice issuer needs from a subscription+plan row.
function financeSubscriptionIdOf(sub: { metadata?: unknown }): string | undefined {
  const m = sub.metadata as { financeSubscriptionId?: unknown } | null | undefined;
  return typeof m?.financeSubscriptionId === 'string' && m.financeSubscriptionId ? m.financeSubscriptionId : undefined;
}

interface SubscriptionForInvoice {
  id: string;
  tenantId: string;
  customerId: string;
  plan: {
    name?: string | null;
    amount?: unknown;
    currency?: string | null;
    taxRate?: unknown;
  } | null;
}

interface IssuedInvoice {
  invoiceId: string | null;
  amount: string;
  currency: string;
  taxAmount: string;
}

/**
 * Builds and persists ONE subscription invoice (recurring base + metered usage +
 * tenant tax), idempotent on the unique `[tenantId, number]`. Shared by the
 * renewal and trial-conversion passes so both go through the SAME taxed path —
 * there is a single money-math authority in billing, and finance owns the
 * canonical cross-service tax calc (see resolveTaxRatePercent).
 *
 * Event emission is left to the caller (renewal vs. activation differ). Metered
 * usage in [usageFrom, usageTo] is folded in and marked billed against the new
 * invoice; the `billedInvoiceId: null` guard keeps that idempotent.
 */
async function issueSubscriptionInvoice(
  prisma: Pick<BillingPrisma, 'invoice' | 'usageRecord'>,
  args: {
    sub: SubscriptionForInvoice;
    number: string;
    labelStart: Date;
    labelEnd: Date;
    usageFrom: Date;
    usageTo: Date;
    dueDate: Date;
    now: Date;
  }
): Promise<IssuedInvoice> {
  const { sub, number, labelStart, labelEnd, usageFrom, usageTo, dueDate, now } = args;
  const currency = sub.plan?.currency;
  if (!currency || !(billingCurrencies as readonly string[]).includes(currency)) {
    throw new Error('Unsupported subscription currency.');
  }

  // Base recurring charge + metered usage for the billed window.
  const base = money(toDecimal(sub.plan?.amount ?? 0));
  const usage = await aggregateUnbilledUsage(prisma, {
    tenantId: sub.tenantId,
    subscriptionId: sub.id,
    from: usageFrom,
    to: usageTo,
  });
  const subtotal = money(base.plus(usage.total));

  // Tenant tax — finance owns the canonical calc; we replicate the default rate.
  const taxRate = resolveTaxRatePercent(sub.plan);
  const tax = computeTax(subtotal, taxRate);
  const total = money(subtotal.plus(tax));

  const lineItems = [
    {
      description: `${sub.plan?.name ?? 'Subscription'} (${labelStart.toISOString().slice(0, 10)} → ${labelEnd.toISOString().slice(0, 10)})`,
      quantity: 1,
      unitPrice: base.toNumber(),
    },
    ...usage.lines.map((l) => ({
      description: `Usage: ${l.metric}`,
      quantity: Number(l.quantity),
      unitPrice: Number(l.unitPrice),
    })),
    ...(tax.greaterThan(0)
      ? [
          {
            description: `Tax (${taxRate.toFixed(2)}%)`,
            quantity: 1,
            unitPrice: tax.toNumber(),
          },
        ]
      : []),
  ];

  const { id: invoiceId } = await prisma.invoice.create({ data: {
    tenantId: sub.tenantId, subscriptionId: sub.id, customerId: sub.customerId, number,
    amount: total.toFixed(2), currency, status: 'OPEN', dueDate, lineItems,
  } });

  // Mark the metered usage records as billed against the new invoice.
  if (invoiceId && usage.recordIds.length > 0) {
    await prisma.usageRecord.updateMany({
      where: { id: { in: usage.recordIds }, billedInvoiceId: null },
      data: { billedInvoiceId: invoiceId, billedAt: now },
    });
  }

  return { invoiceId, amount: total.toFixed(2), currency, taxAmount: tax.toFixed(2) };
}

// A term, its invoice, usage allocation and both notifications commit together.
// Stripe-owned subscriptions are billed by the provider, never by this poller.
export async function billDue(prisma: BillingPrisma, log: LoggerLike, now: Date, tenantId: string, trial: boolean) {
  const due = await prisma.subscription.findMany({
    where: {
      tenantId, deletedAt: null, stripeSubId: null, cancelAtPeriodEnd: false,
      ...(trial ? { status: 'TRIALING', trialEnd: { not: null, lte: now } } :
        { status: 'ACTIVE', autoRenew: true, currentPeriodEnd: { lte: now } }),
    },
    include: { plan: true }, take: MAX_PER_TICK, orderBy: { currentPeriodEnd: 'asc' },
  });
  let count = 0;
  for (const sub of due) {
    try {
      const committed = await prisma.$transaction(async tx => {
        const start = sub.currentPeriodStart, end = sub.currentPeriodEnd;
        const paidFrom = trial ? sub.trialEnd! : end;
        const metadata = sub.metadata && typeof sub.metadata === 'object' && !Array.isArray(sub.metadata)
          ? sub.metadata : {};
        const day = Number(metadata.billingAnchorDay);
        const billingAnchorDay = !trial && Number.isInteger(day) && day >= 1 && day <= 31
          ? day : paidFrom.getUTCDate();
        const next = advancePeriod(paidFrom, sub.plan.interval, billingAnchorDay);
        const claim = await tx.subscription.updateMany({
          where: { tenantId, id: sub.id, updatedAt: sub.updatedAt, deletedAt: null,
            stripeSubId: null, status: sub.status, currentPeriodEnd: end, cancelAtPeriodEnd: false,
            ...(!trial && { autoRenew: true }) },
          data: { status: 'ACTIVE', currentPeriodStart: paidFrom, currentPeriodEnd: next,
            metadata: { ...metadata, billingAnchorDay } },
        });
        if (claim.count !== 1) return false;
        // Bill the upcoming term and collect the previous term's metered usage.
        const number = 'SUB-' + sub.id + '-' + periodStamp(paidFrom);
        const issued = await issueSubscriptionInvoice(tx, {
          sub, number, labelStart: paidFrom, labelEnd: next, usageFrom: start, usageTo: paidFrom,
          dueDate: trial ? now : end, now,
        });
        const common = { tenantId, invoiceId: issued.invoiceId, subscriptionId: sub.id,
          amount: issued.amount, currency: issued.currency };
        const type = trial ? 'subscription.activated' : 'subscription.renewed';
        await tx.outboxMessage.create({ data: {
          tenantId, topic: TOPICS.PAYMENTS, aggregateId: sub.id, key: sub.id, eventType: type,
          headers: { tenantId, eventType: type, source: 'billing-service' },
          payload: { ...common, invoiceNumber: number, planId: sub.planId, taxAmount: issued.taxAmount,
            currentPeriodStart: paidFrom.toISOString(), currentPeriodEnd: next.toISOString(),
            ...(trial ? { reason: 'trial_converted' } : {}) },
        } });
        await tx.outboxMessage.create({ data: {
          tenantId, topic: TOPICS.INVOICES, aggregateId: issued.invoiceId, key: issued.invoiceId, eventType: 'invoice.created',
          headers: { tenantId, eventType: 'invoice.created', source: 'billing-service' },
          payload: { ...common, customerId: sub.customerId, number, financeSubscriptionId: financeSubscriptionIdOf(sub) ?? null,
            source: trial ? 'subscription.trial_conversion' : 'subscription.renewal' },
        } });
        return true;
      });
      if (committed) count++;
    } catch (err) {
      log.warn({ err, subscriptionId: sub.id }, 'Subscription billing rolled back. Review before the next sweep.');
    }
  }
  return count;
}

export async function cancelSubscription(prisma: BillingPrisma, tenantId: string, id: string,
  reason: 'manual' | 'provider' | 'cancel_at_period_end', now: Date) {
  return prisma.$transaction(async tx => {
    const claim = await tx.subscription.updateMany({
      where: { tenantId, id, deletedAt: null, status: { notIn: ['CANCELLED','EXPIRED'] },
        ...(reason === 'cancel_at_period_end' && { cancelAtPeriodEnd: true, currentPeriodEnd: { lte: now } }) },
      data: { status: 'CANCELLED', autoRenew: false, cancelledAt: now, cancelAtPeriodEnd: false },
    });
    if (!claim.count) {
      // An explicit cancellation remains final even if the dunning worker
      // expired this period first. Do not issue a second cancellation event.
      if (reason !== 'cancel_at_period_end') {
        await tx.subscription.updateMany({
          where: { tenantId, id, deletedAt: null, status: 'EXPIRED', dunningExpiredAt: { not: null } },
          data: { dunningExpiredAt: null, preDunningStatus: null, autoRenew: false },
        });
      }
      return false;
    }
    const eventType = 'subscription.cancelled';
    await tx.outboxMessage.create({ data: {
      tenantId, topic: TOPICS.PAYMENTS, aggregateId: id, key: id, eventType: 'subscription.cancelled',
      headers: { tenantId, eventType, source: 'billing-service' }, payload: { tenantId, subscriptionId: id, reason },
    } });
    return true;
  });
}

async function cancelAtPeriodEnd(prisma: BillingPrisma, log: LoggerLike, now: Date, tenantId: string) {
  const due = await prisma.subscription.findMany({
    where: { tenantId, cancelAtPeriodEnd: true, status: { in: ['ACTIVE','TRIALING','PAST_DUE'] },
      deletedAt: null, currentPeriodEnd: { lte: now }, stripeSubId: null },
    take: MAX_PER_TICK,
  });
  let count = 0;
  for (const sub of due) {
    try {
      if (await cancelSubscription(prisma, tenantId, sub.id, 'cancel_at_period_end', now)) count++;
    } catch (err) {
      log.warn({ err, subscriptionId: sub.id }, 'Unable to cancel expired subscription');
    }
  }
  return count;
}

// ─── Pass 5: dunning ────────────────────────────────────────────────────────────
async function runDunning(
  prisma: BillingPrisma,
  log: LoggerLike,
  now: Date,
  tenantId: string
): Promise<{ retries: number; expired: number }> {
  const pastDue = await prisma.subscription.findMany({
    where: { tenantId, status: 'PAST_DUE', deletedAt: null },
    select: { id: true, dunningAttempts: true },
    take: MAX_PER_TICK,
  });
  const stripe = getStripe(log);
  let retries = 0;
  let expired = 0;
  for (const candidate of pastDue) {
    const subscriptionId = candidate.id;
    try {
      const result = await prisma.$transaction(async tx => {
        const locked = await lockSubscription(tx, tenantId, subscriptionId);
        if (locked?.status !== 'PAST_DUE' || locked.dunningAttempts !== candidate.dunningAttempts) return;
        const debt = await reconcileDunning(tx, tenantId, subscriptionId, now);
        if (!debt) return;

        const { sub, due } = debt;
        const since = sub.pastDueSince ?? sub.updatedAt;
        const daysElapsed = (now.getTime() - since.getTime()) / DAY_MS;
        const attempts = sub.dunningAttempts;
        const maxAttempts = DUNNING_RETRY_DAYS.length;
        const envelope = { tenantId, key: subscriptionId, aggregateId: subscriptionId };
        const headers = { tenantId, source: 'billing-service' };

        if (attempts >= maxAttempts) {
          // Give the final day-seven attempt its settlement window.
          if (daysElapsed < DUNNING_RETRY_DAYS[maxAttempts - 1] + 1) return;
          await tx.subscription.update({
            where: { tenantId, id: subscriptionId, status: 'PAST_DUE' },
            data: { status: 'EXPIRED', cancelledAt: now, dunningExpiredAt: now },
          });
          await tx.outboxMessage.create({ data: {
            ...envelope, topic: TOPICS.PAYMENTS, eventType: 'subscription.dunning',
            headers: { ...headers, eventType: 'subscription.dunning' },
            payload: { tenantId, subscriptionId, phase: 'final', outcome: 'expired', attempts },
          } });
          await tx.outboxMessage.create({ data: {
            ...envelope, topic: TOPICS.PAYMENTS, eventType: 'subscription.cancelled',
            headers: { ...headers, eventType: 'subscription.cancelled' },
            payload: { tenantId, subscriptionId, reason: 'dunning_exhausted' },
          } });
          return 'expired';
        }
        const scheduledDay = DUNNING_RETRY_DAYS[attempts];
        if (daysElapsed < scheduledDay) return;
        const attempt = attempts + 1;
        await tx.subscription.update({
          where: { tenantId, id: subscriptionId, status: 'PAST_DUE' },
          data: { dunningAttempts: attempt, lastDunningAt: now },
        });

        const target = due.find(d => d.invoice.stripeInvoiceId);
        let charged = false;
        if (stripe && target?.invoice.stripeInvoiceId) {
          const { invoice, balance } = target;
          await lockInvoice(tx, tenantId, invoice.id);
          const charge = await attemptDunningCharge(stripe, tx, log, {
            tenantId, subscriptionId, attempt, now, invoiceId: invoice.id,
            stripeInvoiceId: target.invoice.stripeInvoiceId, currency: invoice.currency, outstanding: balance.outstanding,
          });
          // Settlement rechecks all other invoices before clearing dunning.
          if (charge.recovered) return 'retried';
          charged = charge.attempted;
        }
        await tx.outboxMessage.create({ data: {
          ...envelope, topic: TOPICS.PAYMENTS, eventType: 'subscription.payment_retry',
          headers: { ...headers, eventType: 'subscription.payment_retry' },
          payload: { tenantId, subscriptionId, attempt, maxAttempts, scheduledDay, charged },
        } });
        await tx.outboxMessage.create({ data: {
          ...envelope, topic: TOPICS.PAYMENTS, eventType: 'subscription.dunning',
          headers: { ...headers, eventType: 'subscription.dunning' },
          payload: { tenantId, subscriptionId, phase: 'retry', attempt, maxAttempts,
            outcome: charged ? 'failed' : 'scheduled' },
        } });
        return 'retried';
      }, { timeout: 12_000 });
      if (result === 'expired') expired++;
      if (result === 'retried') retries++;
    } catch (err) {
      log.warn({ err, subscriptionId }, 'runDunning: skipping subscription');
    }
  }
  return { retries, expired };
}

async function tick(
  prisma: BillingPrisma,
  log: LoggerLike,
  tenantId: string,
  now: Date
): Promise<PollerCounts> {
  const pastDue = await detectPastDue(prisma, log, now, tenantId);
  const trialsConverted = await billDue(prisma, log, now, tenantId, true);
  const renewed = await billDue(prisma, log, now, tenantId, false);
  const cancelled = await cancelAtPeriodEnd(prisma, log, now, tenantId);
  const dunning = await runDunning(prisma, log, now, tenantId);
  return {
    pastDue,
    trialsConverted,
    renewed,
    cancelled,
    dunningRetries: dunning.retries,
    expired: dunning.expired,
  };
}

export function startSubscriptionPoller(
  prisma: BillingPrisma,
  _producer: NexusProducer,
  sweepTenants: () => Promise<string[]>,
  opts: { intervalMs?: number; log?: LoggerLike; now?: () => Date } = {}
): SubscriptionPoller {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const log = opts.log ?? noopLogger;
  let running = false;

  const runOnce = async (): Promise<PollerCounts> => {
    const empty: PollerCounts = {
      pastDue: 0,
      trialsConverted: 0,
      renewed: 0,
      cancelled: 0,
      dunningRetries: 0,
      expired: 0,
    };
    if (running) return empty;
    running = true;
    try {
      // The sweep names the tenants that have subscriptions; every pass after it runs
      // inside one tenant's scope through the tenant-bound client, so the policies
      // decide. Without the sweep there is no tenant to bind and the client refuses -
      // which, under a catch that logs and continues, would stop renewals and dunning
      // while the service reported healthy.
      const tenants = await sweepTenants();
      const total: PollerCounts = { ...empty };
      for (const tenantId of tenants) {
        const counts = await runInTenantScope({ tenantId }, () =>
          tick(prisma, log, tenantId, opts.now?.() ?? new Date())
        );
        total.pastDue += counts.pastDue;
        total.trialsConverted += counts.trialsConverted;
        total.renewed += counts.renewed;
        total.cancelled += counts.cancelled;
        total.dunningRetries += counts.dunningRetries;
        total.expired += counts.expired;
      }
      return total;
    } catch (err) {
      log.warn({ err }, 'subscription poller tick failed; continuing');
      return empty;
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void runOnce();
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
    runOnce,
  };
}
