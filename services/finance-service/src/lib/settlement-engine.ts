import { Decimal } from 'decimal.js';
import { BusinessRuleError } from '@nexus/service-utils';
import { z } from 'zod';

export const Money = Decimal.clone({ precision: 48, rounding: Decimal.ROUND_HALF_UP });
export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new BusinessRuleError(message);
}

export const numeric = z.union([z.string().regex(/^\d+(\.\d+)?$/), z.number().finite().nonnegative()]).transform(String);
export const scheduleBody = z.object({
  milestones: z.array(z.object({
    label: z.string().trim().min(1).max(160),
    trigger: z.enum(['ON_ACCEPTANCE', 'ON_DELIVERY', 'NET_30_ACCEPTANCE', 'FIXED_DATE']),
    percentage: numeric.optional(), amount: numeric.optional(),
    dueAt: z.string().datetime({ offset: true }).optional(),
  }).strict()).min(1).max(100),
}).strict();

// Extended currencies are opt-in per code for the internal receivables ledger.
// Provider billing and contracts stay on the separately verified two-place set.
export function ledgerCurrencyEnabled(currency: string) {
  // Three-decimal support here covers documents only. Contract and
  // external billing still check for two decimals in checkBillingCurrency.
  if (currency === 'KWD') return true;
  return precision(currency) !== 2 && (process.env.NEXUS_FINANCE_LEDGER_CURRENCIES ?? '')
    .split(',').map(code => code.trim()).includes(currency);
}
export function checkDocumentCurrency(currency: string) {
  check(['USD', 'EUR', 'GBP', 'EGP', 'AED', 'SAR', 'QAR'].includes(currency) || ledgerCurrencyEnabled(currency),
    'This currency is not supported for commercial documents.');
}
export function checkBillingCurrency(currency: string) {
  checkDocumentCurrency(currency);
  check(precision(currency) === 2, 'This currency is not enabled for contract or external billing.');
}

export function checkOrderAmounts(order: {
  currency?: string; subtotal: unknown; discountAmount: unknown; taxAmount: unknown; total: unknown;
}) {
  const values = [order.subtotal, order.discountAmount, order.taxAmount, order.total].map(v => new Money(String(v)));
  check(values.every(v => v.isFinite() && v.gte(0) && v.dp() <= precision(order.currency) && v.lt(precision(order.currency) === 3 ? '1000000000000' : '10000000000000')),
    'Order amounts must be nonnegative and precise to the currency’s decimal places.');
  check(values[0]!.gte(values[1]!) && values[0]!.minus(values[1]!).plus(values[2]!).eq(values[3]!),
    'Order total must equal subtotal less discounts plus tax.');
}

export function precision(currency = 'USD') {
  return ['KWD', 'BHD', 'OMR'].includes(currency) ? 3 : ['JPY', 'KRW'].includes(currency) ? 0 : 2;
}

export function storable(amount: Decimal, currency: string) {
  check(amount.isFinite() && amount.gte(0) && amount.dp() <= precision(currency) && (precision(currency) === 2 || ledgerCurrencyEnabled(currency)),
    'Amount cannot be represented exactly on the invoice or quote.');
  return amount.toFixed(precision(currency));
}

// Round cumulative allocations. Subtracting the prior target carries rounding
// dust forward, including when the final instalment is just one minor unit.
export function allocateSchedule(input: z.infer<typeof scheduleBody>, value: string, currency: string) {
  const total = new Money(value);
  check(total.gt(0) && total.lt('1000000000000000'), 'Schedule requires a positive representable total.');
  storable(total, currency);
  const byPercent = input.milestones[0]?.percentage !== undefined;
  let pct = new Money(0), allocated = new Money(0);
  const result = input.milestones.map((item, index) => {
    check((item.percentage !== undefined) === byPercent && (item.amount !== undefined) !== byPercent,
      'Choose either percentages or fixed amounts for the entire schedule.');
    check((item.trigger === 'FIXED_DATE') === !!item.dueAt, 'Supply a due date only for a fixed-date milestone.');
    let amount: Decimal;
    if (byPercent) {
      const part = new Money(item.percentage!);
      check(part.gt(0) && part.dp() <= 4, 'Each percentage must be positive with at most four decimals.');
      pct = pct.plus(part);
      amount = total.times(pct).div(100).toDP(precision(currency)).minus(allocated);
    } else amount = new Money(item.amount!);
    check(amount.gt(0), 'Each milestone must bill at least one minor unit.');
    allocated = allocated.plus(amount);
    return {
      position: index + 1, label: item.label, trigger: item.trigger, percentage: item.percentage ?? null,
      amount: storable(amount, currency), dueAt: item.dueAt ? new Date(item.dueAt) : null,
    };
  });
  check(!byPercent || pct.eq(100), 'Milestone percentages must add up to exactly 100.00%.');
  check(allocated.eq(total), 'Milestone amounts must match the document total exactly.');
  return result;
}

export function milestoneTotals(
  order: { subtotal: string; taxAmount: string; discountAmount: string; total: string; currency: string },
  before: Decimal, amount: Decimal
) {
  const gross = new Money(order.total);
  check(new Money(order.subtotal).minus(order.discountAmount).plus(order.taxAmount).eq(gross),
    'Order subtotal, tax and discount do not reconcile.');
  const share = (value: string) => {
    const portion = (n: Decimal) => n.times(value).div(gross).toDP(precision(order.currency));
    return portion(before.plus(amount)).minus(portion(before));
  };
  const tax = share(order.taxAmount), discount = share(order.discountAmount);
  const net = amount.minus(tax);
  return {
    subtotal: storable(net.plus(discount), order.currency), discountAmount: storable(discount, order.currency),
    taxAmount: storable(tax, order.currency), total: storable(amount, order.currency), net: storable(net, order.currency),
  };
}

const dayMs = 86_400_000;
export function dayNumber(date: Date) {
  return Math.floor(date.getTime() / dayMs);
}

// Contract end is exclusive. Whole UTC calendar days avoid DST offsets.
export function prorate(periodStart: Date, effective: Date, end: Date, fullAmount: string, currency: string) {
  const billingPeriodDays = dayNumber(end) - dayNumber(periodStart);
  const remainingDays = dayNumber(end) - dayNumber(effective);
  check(remainingDays > 0 && remainingDays <= billingPeriodDays, 'Effective date must lie within the billing period.');
  const charge = new Money(fullAmount).mul(remainingDays).div(billingPeriodDays).toDP(precision(currency));
  return { billingPeriodDays, remainingDays, charge: storable(charge, currency) };
}

// Anchor each boundary to the original day, so Jan 31 -> Feb 28 -> Mar 31.
// Add unrounded fractions of each calendar period before rounding the charge.
export function recurringCharge(start: Date, effective: Date, end: Date, months: number, amount: string, currency: string) {
  const first = dayNumber(start), from = dayNumber(effective), last = dayNumber(end);
  check([1, 3, 12].includes(months) && first <= from && from < last, 'Effective date must lie within the billing period.');
  let boundary = first, periods = new Money(0);
  for (let i = 1; boundary < last; i++) {
    const month = start.getUTCMonth() + months * i;
    const year = start.getUTCFullYear();
    const lastOfMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const next = dayNumber(new Date(Date.UTC(year, month, Math.min(start.getUTCDate(), lastOfMonth))));
    const days = Math.min(last, next) - Math.max(from, boundary);
    if (days > 0) periods = periods.plus(new Money(days).div(next - boundary));
    boundary = next;
  }
  return { billingPeriodDays: last - first, remainingDays: last - from,
    charge: storable(periods.times(amount).toDP(precision(currency)), currency) };
}

export function uplift(base: string, percent: string, currency: string) {
  const rate = new Money(percent);
  check(rate.gte(0) && rate.lt(1000) && rate.dp() <= 4, 'Invalid annual uplift percentage.');
  return storable(new Money(base).times(rate.plus(100)).div(100).toDP(precision(currency)), currency);
}
