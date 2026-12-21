import { Decimal } from 'decimal.js';
import { NexusError } from '@nexus/service-utils';

const Money = Decimal.clone({ precision: 48 });
type Value = { toString(): string };
interface Document { currency: string; amount: string; orderId?: string; orderAmount?: string }
interface Invoice {
  id: string; status: string; orderId: string | null; total: Value; paidAmount: Value | null;
  creditedAmount?: Value; withholdingAmount: Value; pendingChequeAmount: Value; dueDate: Date | null; currency: string;
}
interface Profile {
  currency: string; creditLimit: Value | null; maxOverdueDays: number | null;
  externalOpenArBalance?: Value | null; overdueAmount?: Value | null; oldestOpenInvoiceDate?: Date | null;
}
interface Rate { fromCurrency: string; toCurrency: string; rate: Value }
type Order = { id: string; total: Value; currency: string };
const amount = (value?: Value | null) => new Money(value?.toString() ?? '0');
const positive = (value: Decimal) => Money.max(0, value);
const day = (date: Date) => Math.floor(date.getTime() / 86400000);

/** Caller supplies a single effective-time FX snapshot ordered newest first. */
export function evaluateCreditExposure(
  profile: Profile, current: Document, invoices: Invoice[], orders: Order[], rates: Rate[], now: Date,
) {
  const currency = profile.currency;
  const lockedRates: Record<string, string> = {};
  function normalize(value: Decimal, from: string) {
    if (from === currency || value.isZero()) return value;
    if (!lockedRates[from]) {
      const direct = rates.find(r => r.fromCurrency === from && r.toCurrency === currency);
      const inverse = rates.find(r => r.toCurrency === from && r.fromCurrency === currency);
      const rate = amount((direct ?? inverse)?.rate);
      if (!rate.gt(0)) throw new NexusError('CREDIT_FX_MISSING', 'Missing credit conversion rate for ' + from + ' / ' + currency, 422);
      lockedRates[from] = (direct ? rate : new Money(1).div(rate)).toString();
    }
    return value.mul(lockedRates[from]!);
  }

  const billed = new Map<string, Decimal>();
  let open = amount(0), overdue = amount(0), pendingCheques = amount(0);
  let maxOverdueDaysObserved = profile.oldestOpenInvoiceDate && amount(profile.overdueAmount).gt(0)
    ? Math.max(0, day(now) - day(profile.oldestOpenInvoiceDate)) : 0;
  for (const row of invoices) {
    if (row.status === 'VOID') continue;
    if (row.orderId) {
      billed.set(row.orderId, amount(billed.get(row.orderId)).plus(normalize(amount(row.total), row.currency)));
    }
    if (row.status === 'PAID' || row.status === 'UNCOLLECTIBLE') continue;
    // Deposits suspend collection, but only cleared cash releases the buyer's credit.
    const unpaid = positive(amount(row.total).minus(amount(row.withholdingAmount))
      .minus(amount(row.paidAmount)).minus(amount(row.creditedAmount)));
    const deposited = Money.min(unpaid, positive(amount(row.pendingChequeAmount)));
    pendingCheques = pendingCheques.plus(normalize(deposited, row.currency));
    const remaining = unpaid.minus(deposited);
    if (remaining.isZero()) continue;
    const due = normalize(remaining, row.currency);
    open = open.plus(due);
    // Draft invoices reserve credit but cannot be overdue before issuance.
    if (row.status !== 'DRAFT' && row.dueDate && day(row.dueDate) < day(now)) {
      overdue = overdue.plus(due);
      maxOverdueDaysObserved = Math.max(maxOverdueDaysObserved, day(now) - day(row.dueDate));
    }
  }
  // ERP AR mirrors local invoices. Count the higher balance, not both ledgers.
  const openAR = Money.max(open, amount(profile.externalOpenArBalance));
  const overdueAR = Money.max(overdue, amount(profile.overdueAmount));
  let pending = amount(0);
  for (const row of orders) {
    const unbilled = normalize(amount(row.total), row.currency).minus(amount(billed.get(row.id)));
    // A whole-order invoice replaces the remaining order, a milestone only its gross portion.
    if (current.orderId === row.id && current.orderAmount == null) continue;
    const replaced = current.orderId === row.id ? normalize(amount(current.orderAmount), current.currency) : amount(0);
    pending = pending.plus(positive(unbilled.minus(replaced)));
  }
  const requested = normalize(amount(current.amount), current.currency);
  const exposure = Money.max(openAR, open.plus(pendingCheques)).plus(pending).plus(requested);
  const availableCredit = profile.creditLimit == null ? null : positive(amount(profile.creditLimit).minus(exposure)).toString();
  const breachReasons: string[] = [];
  if (profile.creditLimit != null && exposure.gt(amount(profile.creditLimit))) breachReasons.push('CREDIT_LIMIT');
  if (profile.maxOverdueDays != null && maxOverdueDaysObserved > profile.maxOverdueDays) breachReasons.push('AR_AGING');
  return {
    currency, lockedRates, projectedExposure: exposure.toString(), requestedAmount: requested.toString(),
    creditLimit: profile.creditLimit?.toString() ?? null, openArBalance: openAR.toString(),
    availableCredit, pendingChequeBalance: pendingCheques.toString(),
    pendingOrdersBalance: pending.toString(), overdueAmount: overdueAR.toString(),
    maxOverdueDaysObserved, maxOverdueDays: profile.maxOverdueDays, breachReasons,
  };
}
