import { resolveIssuer } from '../lib/issuer.js';
import { taxCountry } from '../lib/tax-country.js';
import { checkBillingCurrency } from '../lib/settlement-engine.js';
/**
 * billing's invoice.created -> the AR invoice finance issues for that billing period.
 *
 * This is the consumer nobody wrote. Without it Invoice.externalInvoiceId is set by
 * nothing, so every payment.received arrives with no finance invoice to attach to and
 * is parked as unapplied cash.
 *
 * Finance recomputes; it does not adopt billing's total. That is the owner's call
 * (the AR document for a Saudi customer is the ZATCA one, and the tax on it is
 * finance's to compute). billing's event carries no line items and no tax split, only
 * a total, so finance derives the line from its own Subscription and taxes it itself.
 * When the two totals disagree the AR document keeps finance's number and the
 * difference is logged with both, because billing's total also includes metered usage
 * and a billing-side default tax rate that finance does not see.
 *
 * Every refusal is final: the event is logged and dropped, never retried, so each log
 * line carries a stable `reason` (no_rate, rate_out_of_range, ambiguous_subscription,
 * no_subscription, currency_mismatch, incomplete_event, own_event) and the text
 * 'REFUSED, no retry'. Count them by that field; a drop is otherwise invisible next
 * to a delivery.
 *
 * Things this refuses to do, each by returning an outcome rather than guessing:
 *   - invent a tax rate. The CPQ pricing engine falls back to a hard-coded 10% when
 *     nothing is configured; an issued tax document must not. No rate resolved from
 *     the account's tax zone, its country, or the tenant default -> not issued.
 *   - pick a subscription when the account has several. billing's event names its own
 *     subscription id, not finance's, so the link is the optional financeSubscriptionId
 *     billing now sends; without it, exactly one ACTIVE subscription on the account is
 *     unambiguous and anything else is not issued.
 *   - issue twice. One AR invoice per billing invoice, held by the partial unique on
 *     (tenantId, externalInvoiceId); the handler reads first and treats the unique
 *     violation as a duplicate when two replicas race.
 *
 * The account mirror is empty in production (nothing creates a finance Account row), so
 * the Account read is allowed to return null: tax then resolves from the tenant default.
 */
import { NexusConsumer, TOPICS } from '@nexus/kafka';
import { OutboxWriter } from '@nexus/outbox';
import { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { toDecimal, roundMoney } from '../lib/money.js';
import { createFlatRateTaxProvider } from '../cpq/tax-engine.js';
import { generateInvoiceNumber } from '../services/invoices.service.js';
import { withEventTenant } from './tenant-binding.js';

interface LoggerLike {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface BillingInvoiceCreatedEvent {
  tenantId: string;
  /** billing's invoice id. */
  invoiceId?: string;
  number?: string;
  /** billing's own subscription id. */
  subscriptionId?: string;
  /** finance's subscription id, when billing knows it (its mirror metadata). */
  financeSubscriptionId?: string;
  /** finance's Account.id, by construction on the subscription path. */
  customerId?: string;
  amount?: number | string;
  currency?: string;
  source?: string;
}

export type IssueOutcome =
  | 'issued'
  | 'duplicate'
  | 'skipped-not-billing'
  | 'skipped-incomplete-event'
  | 'skipped-no-subscription'
  | 'skipped-ambiguous-subscription'
  | 'skipped-currency-mismatch'
  | 'skipped-no-tax-rate'
  | 'skipped-rate-out-of-range';

/** billing's subscription invoices say where they came from; finance's own do not. */
export function isBillingSubscriptionInvoice(payload: Record<string, unknown>): boolean {
  if ('billingInvoiceId' in payload) return false;
  return typeof payload.source === 'string' && payload.source.startsWith('subscription.');
}

type Rate = { fraction: number; percent: number; rowId: string; from: 'tax-zone' | 'country' | 'tenant-default' };

/** Fractions in TaxRate.rate (0.15), as the pricing engine reads them. No hard-coded fallback. */
async function resolveTaxPercent(
  prisma: FinancePrisma,
  tenantId: string,
  account: { taxZoneId?: string | null; country?: string | null } | null
): Promise<Rate | null> {
  const db = prisma as any;
  const mk = (r: { id?: string; rate: unknown }, from: Rate['from']): Rate => ({
    fraction: Number(r.rate),
    percent: Number(r.rate) * 100,
    rowId: String(r.id ?? 'unknown'),
    from,
  });
  if (account?.taxZoneId) {
    const r = await db.taxRate.findFirst({
      where: { tenantId, zoneId: account.taxZoneId, isActive: true },
      orderBy: { isDefault: 'desc' },
      select: { id: true, rate: true },
    });
    if (r) return mk(r, 'tax-zone');
  }
  const country = taxCountry(account?.country);
  if (country) {
    const zone = await db.taxZone.findFirst({
      where: { tenantId, country, isActive: true },
      select: { rates: { where: { isActive: true }, orderBy: { isDefault: 'desc' }, take: 1, select: { id: true, rate: true } } },
    });
    const r = zone?.rates?.[0];
    if (r && r.rate !== undefined && r.rate !== null) return mk(r, 'country');
  }
  const d = await db.taxRate.findFirst({
    where: { tenantId, isDefault: true, isActive: true, zone: { isActive: true, country: null } },
    select: { id: true, rate: true },
  });
  if (d) return mk(d, 'tenant-default');
  return null;
}

export async function handleBillingInvoiceCreated(
  prisma: FinancePrisma,
  log: LoggerLike,
  event: BillingInvoiceCreatedEvent
): Promise<IssueOutcome> {
  const { tenantId } = event;
  const billingInvoiceId = event.invoiceId;
  const accountId = event.customerId;
  if (!billingInvoiceId || !accountId) {
    log.warn({ reason: 'incomplete_event', tenantId, billingInvoiceId }, 'REFUSED, no retry: billing invoice.created lacked invoiceId or customerId; not issuing');
    return 'skipped-incomplete-event';
  }
  const db = prisma as any;

  const already = await db.invoice.findFirst({
    where: { tenantId, externalInvoiceId: billingInvoiceId },
    select: { id: true },
  });
  if (already) return 'duplicate';

  let subscription: any = null;
  if (event.financeSubscriptionId) {
    subscription = await db.subscription.findFirst({
      where: { tenantId, id: event.financeSubscriptionId, accountId },
    });
  } else {
    const active = await db.subscription.findMany({
      where: { tenantId, accountId, status: 'ACTIVE' },
      take: 2,
    });
    if (active.length > 1) {
      log.error({ reason: 'ambiguous_subscription', tenantId, accountId, billingInvoiceId }, 'REFUSED, no retry: account has several active subscriptions and the event names none; not issuing');
      return 'skipped-ambiguous-subscription';
    }
    subscription = active[0] ?? null;
  }
  if (!subscription) {
    log.error({ reason: 'no_subscription', tenantId, accountId, billingInvoiceId }, 'REFUSED, no retry: no finance subscription for this billing invoice; not issuing');
    return 'skipped-no-subscription';
  }

  const currency = String(subscription.currency);
  checkBillingCurrency(currency);
  if (event.currency && event.currency.toUpperCase() !== currency.toUpperCase()) {
    log.error({ reason: 'currency_mismatch', tenantId, billingInvoiceId, eventCurrency: event.currency, currency }, 'REFUSED, no retry: billing and finance disagree on currency; not issuing');
    return 'skipped-currency-mismatch';
  }

  const account = await db.account.findFirst({
    where: { tenantId, id: accountId },
    select: { taxZoneId: true, country: true },
  });
  const rate = await resolveTaxPercent(prisma, tenantId, account ?? null);
  if (!rate) {
    log.error({ reason: 'no_rate', tenantId, accountId, billingInvoiceId }, 'REFUSED, no retry: no tax rate configured for this account, its country or the tenant; not issuing a tax document at an invented rate');
    return 'skipped-no-tax-rate';
  }

  // TaxRate.rate carries no unit in the schema and no code inserts a row, so the
  // fraction convention (0.15) is a choice, not a fact. A row holding 15 would
  // otherwise issue 1500% tax. Refuse anything outside [0, 1] and name the row.
  // 0 is a real rate (zero-rated supply), distinct from no row at all (no_rate).
  if (!(Number.isFinite(rate.fraction) && rate.fraction >= 0 && rate.fraction <= 1)) {
    log.error(
      { reason: 'rate_out_of_range', tenantId, accountId, billingInvoiceId, taxRateId: rate.rowId, rate: rate.fraction, taxRateFrom: rate.from },
      `REFUSED, no retry: TaxRate ${rate.rowId} holds ${rate.fraction}, outside [0, 1]; rates are fractions (0.15 = 15%). Fix the row.`
    );
    return 'skipped-rate-out-of-range';
  }

  const quantity = Number(subscription.quantity);
  const unitPrice = toDecimal(subscription.unitPrice.toString());
  const net = roundMoney(unitPrice.times(quantity));
  const computation = createFlatRateTaxProvider({ rate: rate.percent, name: 'VAT' }).compute({
    tenantId,
    jurisdiction: account?.country ?? '*',
    currency,
    lines: [{ key: subscription.id, taxable: true, amount: net }],
  });
  const line = computation.lines[0]!;
  // An explicit zero rate is a statement (zero-rated supply), not an absence of tax.
  // The schema has no tax-category column, so it is recorded on each line and on the
  // invoice's customFields; the ZATCA route does not read the category yet.
  const taxCategory = rate.fraction === 0 ? 'ZERO_RATED' : 'STANDARD';
  const lineItems = [
    {
      description: String(subscription.planName),
      quantity,
      unitPrice: unitPrice.toNumber(),
      // Two readers, two spellings: the PDF renderer reads taxPercent/taxAmount, the
      // ZATCA submit route reads vatRate (a fraction, defaulting to 0.15 when absent)
      // and vatAmount. Writing only one pair would make the other silently wrong.
      taxPercent: line.taxPercent,
      taxAmount: line.tax,
      vatRate: rate.fraction,
      vatAmount: line.tax,
      taxCategory,
      total: line.gross,
    },
  ];

  if (event.amount !== undefined && !roundMoney(event.amount).equals(roundMoney(computation.total))) {
    log.warn(
      { tenantId, billingInvoiceId, billingTotal: String(event.amount), financeTotal: computation.total, taxFrom: rate.from },
      'finance recomputed a different total than billing; the AR invoice keeps the finance figure'
    );
  }

  const outbox = new OutboxWriter(prisma as never);
  try {
    await (prisma as any).$transaction(async (tx: any) => {
      const invoiceNumber = await generateInvoiceNumber(tx, tenantId);
      const issuedAt = new Date();
      const created = await tx.invoice.create({
        data: {
          tenantId,
          accountId,
          subscriptionId: subscription.id,
          externalInvoiceId: billingInvoiceId,
          invoiceNumber,
          status: 'SENT', issuedAt, sentAt: issuedAt, issuerSnapshot: await resolveIssuer(tx, tenantId, null),
          currency,
          subtotal: computation.subtotal.toFixed(2),
          taxAmount: computation.taxTotal.toFixed(2),
          discountAmount: '0.00',
          total: computation.total.toFixed(2),
          lineItems: lineItems as unknown as Prisma.InputJsonValue,
          customFields: { billingInvoiceNumber: event.number ?? null, taxRateFrom: rate.from, taxTreatment: taxCategory } as Prisma.InputJsonValue,
        },
      });
      await outbox.schedule(tx as never, {
        topic: TOPICS.INVOICES,
        tenantId,
        aggregateId: created.id,
        correlationId: `invoice.created:${created.id}`,
        headers: { eventType: 'invoice.created', source: 'finance-service', tenantId },
        payload: {
          invoiceId: created.id,
          accountId,
          total: computation.total,
          currency,
          billingInvoiceId,
        },
      });
    });
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2002') return 'duplicate';
    throw err;
  }
  return 'issued';
}

export async function startBillingInvoiceIssuerConsumer(
  prisma: FinancePrisma,
  log: LoggerLike
): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('finance-service.billing-invoice-issuer');
  consumer.on('invoice.created', async (event) => {
    const payload = event.payload as Record<string, unknown>;
    if (!isBillingSubscriptionInvoice(payload)) {
      // finance's own invoice.created carries billingInvoiceId; count it so a
      // dropped event is never indistinguishable from a handled one.
      if ('billingInvoiceId' in payload) log.info({ reason: 'own_event' }, 'ignored, no retry: finance\'s own invoice.created');
      return;
    }
    await withEventTenant(event.tenantId, 'invoice.created', log, async () => {
      await handleBillingInvoiceCreated(prisma, log, {
        ...(payload as unknown as BillingInvoiceCreatedEvent),
        tenantId: event.tenantId,
      });
    });
  });
  await consumer.subscribe([TOPICS.INVOICES]);
  await consumer.start();
  return consumer;
}
