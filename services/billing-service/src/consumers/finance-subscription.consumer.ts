import { advancePeriod } from '../lib/billing-period.js';
import { billingCurrencies, preciseAmount, toDecimal } from '../lib/billing-math.js';
import { runInTenantScope } from '@nexus/service-utils';
import { NexusConsumer, TOPICS } from '@nexus/kafka';
import type { NexusProducer } from '@nexus/kafka';
import type { BillingPrisma } from '../prisma.js';
import { getStripe, provisionStripeSubscription, type StripePlanRef } from '../lib/stripe.js';

interface LoggerLike {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

const noopLogger: LoggerLike = {
  info: (...args: unknown[]) => console.info('[billing.finance-subscription]', ...args),
  warn: (...args: unknown[]) => console.warn('[billing.finance-subscription]', ...args),
  error: (...args: unknown[]) => console.error('[billing.finance-subscription]', ...args),
};

// Shape of the finance `subscription.created` domain event payload
// (published by finance-service on TOPICS.CONTRACTS). Everything is optional
// on the wire; the handler guards each field.
type FinanceSubscriptionPayload = {
  subscriptionId?: string;
  accountId?: string;
  productId?: string;
  planName?: string;
  status?: string;
  quantity?: number;
  unitPrice?: number;
  currency?: string;
  billingPeriod?: string;
  mrr?: number;
  arr?: number;
  startDate?: string;
  nextBillingDate?: string | null;
  sourceOrderId?: string;
  sourceOrderNumber?: string | null;
  sourceQuoteId?: string;
  sourceQuoteNumber?: string | null;
};

type SubscriptionEventLike = {
  type?: string;
  tenantId?: string;
  correlationId?: string;
  payload?: unknown;
};

function toStr(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function toNum(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toDate(value: unknown, fallback: Date): Date {
  if (typeof value === 'string' || typeof value === 'number') {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return fallback;
}

// Maps a finance billingPeriod to a billing Plan interval.
function planInterval(period: string): string {
  const p = period.trim().toUpperCase();
  if (p === 'ANNUAL' || p === 'YEARLY' || p === 'QUARTERLY' || p === 'WEEKLY') return p;
  return 'MONTHLY';
}

interface StripeMirrorResult {
  stripeSubId: string | null;
  stripeCustomerId: string | null;
  stripeStatus: string | null;
  stripeLatestInvoiceId: string | null;
}

/**
 * Provisions a real Stripe Subscription for the finance-mirrored subscription.
 * Safe no-op (returns all-null) when STRIPE_SECRET_KEY is unset — billing must
 * never require Stripe to be configured. Retry uncertain provisioning on the
 * same finance id before enabling billing.
 */
async function maybeCreateStripeSubscription(
  prisma: BillingPrisma,
  log: LoggerLike,
  args: {
    tenantId: string;
    accountId: string;
    financeSubscriptionId: string;
    quantity: number;
    plan: StripePlanRef;
  }
): Promise<StripeMirrorResult> {
  const empty: StripeMirrorResult = {
    stripeSubId: null,
    stripeCustomerId: null,
    stripeStatus: null,
    stripeLatestInvoiceId: null,
  };
  const stripe = getStripe(log);
  if (!stripe) {
    // Stub mode: getStripe() already warned once. Mirror locally only.
    return empty;
  }
  try {
    return await provisionStripeSubscription(stripe, prisma, log, {
      tenantId: args.tenantId,
      accountId: args.accountId,
      financeSubscriptionId: args.financeSubscriptionId,
      quantity: args.quantity,
      plan: args.plan,
    });
  } catch (err) {
    log.warn({ err, financeSubscriptionId: args.financeSubscriptionId }, 'Stripe provisioning requires reconciliation');
    throw err;
  }
}

/**
 * Ensures a billing Plan exists for the finance product/plan and returns its id.
 * Plans are keyed by (tenantId, name); name is derived from the finance plan.
 */
export async function ensurePlan(
  prisma: BillingPrisma,
  tenantId: string,
  args: { name: string; amount: number; currency: string; interval: string; productId?: string; taxRate?: unknown; trialDays?: number; features?: unknown }
): Promise<{ id: string; stripePriceId: string | null }> {
  const existing = await prisma.plan.findFirst({
    where: { tenantId, name: args.name },
  });
  if (existing) {
    // Finance can sell the same product to two accounts on different negotiated
    // totals. Never overwrite an existing price, inherit a Stripe price id, or
    // use a variant to work around a retired plan or a cadence/currency change.
    if (args.productId && existing.isActive && !existing.deletedAt && !existing.stripePriceId &&
        existing.currency === args.currency && existing.interval === args.interval &&
        !toDecimal(existing.amount).eq(args.amount)) {
      const variant = [args.name, args.productId, args.currency, toDecimal(args.amount).toFixed(2), args.interval].join(' / ');
      return ensurePlan(prisma, tenantId, {
        ...args, name: variant, productId: undefined,
        taxRate: existing.taxRate, trialDays: existing.trialDays, features: existing.features,
      });
    }
    if (existing.currency !== args.currency || existing.interval !== args.interval ||
        !toDecimal(existing.amount).eq(args.amount) || existing.deletedAt || !existing.isActive) {
      throw new Error('Existing billing plan differs from the finance terms. Reconcile before billing.');
    }
    return { id: existing.id, stripePriceId: existing.stripePriceId };
  }
  try {
    const created = await prisma.plan.create({
      data: {
        tenantId,
        name: args.name,
        ...(args.taxRate != null ? { taxRate: String(args.taxRate) } : {}),
        ...(args.trialDays != null ? { trialDays: args.trialDays } : {}),
        ...(args.features != null ? { features: args.features as object } : {}),
        amount: args.amount,
        currency: args.currency,
        interval: args.interval,
      },
    });
    return { id: created.id, stripePriceId: created.stripePriceId };
  } catch {
    // Concurrent create (unique [tenantId, name]) — re-read.
    const race = await prisma.plan.findFirst({ where: { tenantId, name: args.name } });
    if (race && race.currency === args.currency && race.interval === args.interval &&
        toDecimal(race.amount).eq(args.amount) && race.isActive && !race.deletedAt) {
      return { id: race.id, stripePriceId: race.stripePriceId };
    }
    throw new Error(`Failed to ensure billing plan "${args.name}"`);
  }
}

export async function handleFinanceSubscriptionCreated(
  prisma: BillingPrisma,
  log: LoggerLike,
  event: SubscriptionEventLike
): Promise<void> {
  if (event.type && event.type !== 'subscription.created') return;
  const payload = (event.payload ?? {}) as FinanceSubscriptionPayload;
  const tenantId = toStr(event.tenantId ?? (payload as Record<string, unknown>).tenantId);
  const financeSubscriptionId = toStr(payload.subscriptionId);
  const accountId = toStr(payload.accountId);

  if (!tenantId || !financeSubscriptionId || !accountId) {
    log.warn({ tenantId, financeSubscriptionId, accountId }, 'Skipping finance subscription mirror: missing anchors');
    return;
  }

  // Idempotency: one billing Subscription per finance subscription id.
  const already = await prisma.subscription.findFirst({
    where: {
      tenantId,
      metadata: { path: ['financeSubscriptionId'], equals: financeSubscriptionId },
      deletedAt: null,
    },
  });
  if (already) {
    log.info({ financeSubscriptionId, billingSubscriptionId: already.id }, 'Finance subscription already mirrored; skipping');
    return;
  }

  const currency = toStr(payload.currency);
  if (!(billingCurrencies as readonly string[]).includes(currency)) {
    throw new Error('Unsupported finance subscription currency.');
  }
  const billingPeriod = toStr(payload.billingPeriod) || 'MONTHLY';
  const interval = planInterval(billingPeriod);
  const quantity = Number(payload.quantity ?? 1);
  const unitPrice = Number(payload.unitPrice);
  const planAmount = toDecimal(unitPrice).times(quantity).toNumber();
  if (!Number.isSafeInteger(quantity) || quantity < 1 || !Number.isFinite(unitPrice) || unitPrice < 0 ||
      !preciseAmount(unitPrice) || !preciseAmount(planAmount)) {
    throw new Error('Finance subscription amount cannot be represented exactly.');
  }
  const planName = toStr(payload.planName) || `Finance plan ${toStr(payload.productId) || financeSubscriptionId}`;

  const start = toDate(payload.startDate, new Date());
  const end = toDate(payload.nextBillingDate, advancePeriod(start, billingPeriod));

  const plan = await ensurePlan(prisma, tenantId, {
    name: planName,
    productId: toStr(payload.productId),
    amount: planAmount,
    currency,
    interval,
  });
  const planId = plan.id;

  const stripe = await maybeCreateStripeSubscription(prisma, log, {
    tenantId,
    accountId,
    financeSubscriptionId,
    // The billing plan already includes the entire order quantity.
    quantity: 1,
    plan: {
      id: plan.id,
      name: planName,
      amount: planAmount,
      currency,
      interval,
      stripePriceId: plan.stripePriceId,
    },
  });

  try {
    const created = await prisma.subscription.create({
      data: {
        tenantId,
        customerId: accountId,
        planId,
        status: toStr(payload.status) || 'ACTIVE',
        currentPeriodStart: start,
        currentPeriodEnd: end,
        stripeSubId: stripe.stripeSubId,
        metadata: {
          billingAnchorDay: start.getUTCDate(),
          financeSubscriptionId,
          financeProductId: toStr(payload.productId) || null,
          financeOrderId: toStr(payload.sourceOrderId) || null,
          financeOrderNumber: payload.sourceOrderNumber ?? null,
          financeQuoteId: toStr(payload.sourceQuoteId) || null,
          financeQuoteNumber: payload.sourceQuoteNumber ?? null,
          source: 'finance-service.subscription.created',
          mrr: toNum(payload.mrr, planAmount),
          arr: toNum(payload.arr, planAmount * 12),
          // Stripe linkage (null in stub mode). stripeCustomerId is persisted
          // here because there is no first-class column for it.
          stripeCustomerId: stripe.stripeCustomerId,
          stripeStatus: stripe.stripeStatus,
          stripeLatestInvoiceId: stripe.stripeLatestInvoiceId,
        },
      },
    });
    log.info(
      { financeSubscriptionId, billingSubscriptionId: created.id, planId },
      'Mirrored finance subscription into billing (SoR = finance-service)'
    );
  } catch (err) {
    log.error({ err, financeSubscriptionId }, 'Failed to mirror finance subscription into billing');
    throw err;
  }
}

export async function startFinanceSubscriptionConsumer(
  prisma: BillingPrisma,
  log: LoggerLike = noopLogger,
  _producer?: NexusProducer
): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('billing-service.finance-subscription');

  // Bound from the event envelope: the handler's Prisma calls now run inside the
  // tenant scope of the event, so the policies decide. An envelope with no tenant is
  // refused rather than handled unscoped.
  consumer.on('subscription.created', async (event) => {
    const tenantId = (event as { tenantId?: unknown }).tenantId;
    if (typeof tenantId !== 'string' || tenantId.length === 0) {
      throw new Error('subscription.created arrived with no tenantId on the envelope; refusing to handle it unscoped');
    }
    await runInTenantScope({ tenantId }, () =>
      handleFinanceSubscriptionCreated(prisma, log, {
        type: event.type,
        tenantId,
        correlationId: event.correlationId,
        payload: (event as { payload?: unknown }).payload,
      })
    );
  });

  await consumer.subscribe([TOPICS.CONTRACTS]);
  await consumer.start();
  return consumer;
}
