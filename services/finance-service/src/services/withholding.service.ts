import { Money as Decimal, precision, storable } from '../lib/settlement-engine.js';
import { BusinessRuleError, ConflictError, NotFoundError } from '@nexus/service-utils';
import { Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { roundMoney as round } from '../lib/money.js';

type Money = { toString(): string } | string | number;
interface Scope { legalEntityId?: string | null; taxClassification?: string | null; category?: string | null }
interface Rule extends Scope { id: string; ratePercent: Money }
type Client = Pick<Prisma.TransactionClient, 'withholdingTaxRule' | 'legalEntity'>;
const decimal = (x: Money | null | undefined) => new Decimal(x?.toString() ?? '0');
const keys = ['legalEntityId', 'taxClassification', 'category'] as const;

export function taxScope(value: unknown): Scope {
  const fields = (value ?? {}) as Record<string, unknown>;
  return Object.fromEntries(keys.map(key => {
    const v = fields[key];
    return [key, typeof v === 'string' && v.trim() ? v.trim() : null];
  }));
}

// Prefer a more narrowly scoped rule. An ambiguous tie requires an explicit
// combination rule rather than quietly applying the more favorable rate.
export function selectRule(rules: Rule[], scope: Scope) {
  const match = rules.filter(rule => keys.every(k => !rule[k] || rule[k] === scope[k]));
  const rank = (rule: Rule) => keys.filter(k => rule[k]).length;
  match.sort((a, b) => rank(b) - rank(a));
  if (match[0] && match[1] && rank(match[0]) === rank(match[1])) {
    throw new BusinessRuleError('Ambiguous withholding rules. Configure an explicit combination.');
  }
  return match[0] ?? null;
}

export async function calculateWithholding(
  db: Client, tenantId: string, fields: unknown, subtotal: Money, discount: Money, currency = 'USD'
) {
  const scope = taxScope(fields);
  const rules = await db.withholdingTaxRule.findMany({
    where: { tenantId, active: true, AND: keys.filter(k => k !== 'legalEntityId' || scope.legalEntityId).map(k => ({
      OR: [{ [k]: null }, { [k]: scope[k] ?? null }],
    })) },
  });
  if (!scope.legalEntityId && rules.some(row => row.legalEntityId)) {
    const seller = await db.legalEntity.findFirst({
      where: { tenantId, isActive: true }, select: { id: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
    scope.legalEntityId = seller?.id ?? null;
  }
  const rule = selectRule(rules, scope);
  const base = decimal(subtotal).minus(decimal(discount));
  if (base.isNegative()) throw new BusinessRuleError('Discount exceeds gross subtotal');
  const rate = decimal(rule?.ratePercent);
  if (rate.lt(0) || rate.gt(100)) throw new BusinessRuleError('Invalid withholding rate');
  const withholding = base.times(rate).div(100).toDecimalPlaces(precision(currency), Decimal.ROUND_HALF_UP);
  return {
    ratePercent: rate.toFixed(4),
    withholdingRuleId: rule?.id ?? null,
    withholdingAmount: new Prisma.Decimal(storable(withholding, currency)),
  };
}

// Redistribute the rounded document tax on cumulative line totals. This avoids
// both rounding drift and a negative last line when many small lines round up.
export function allocateWithholding(raw: unknown, amount: Money, ratePercent?: string, currency = 'USD'): Prisma.InputJsonValue {
  const roundMoney = (value: InstanceType<typeof Decimal>) => round(value, currency);
  if (!Array.isArray(raw)) throw new BusinessRuleError('Invoice lines must be an array');
  const rows = raw as Record<string, unknown>[];
  const withheld = decimal(amount);
  if (withheld.isZero()) return rows.map(row => {
    const clean = { ...row };
    delete clean.whtAmount;
    delete clean.whtRate;
    return clean;
  }) as Prisma.InputJsonArray;
  const weights = rows.map(row => {
    const unit = decimal(String(row.unitPrice ?? 0));
    const gross = roundMoney(unit.times(String(row.quantity ?? row.qty ?? 1)));
    return row.listPrice != null ? gross :
      gross.minus(roundMoney(gross.times(String(row.discountPercent ?? 0)).div(100)));
  });
  const net = weights.reduce((s, n) => s.plus(n), new Decimal(0));
  if (net.lte(0)) throw new BusinessRuleError('Withholding requires a positive taxable base');
  let applied = new Decimal(0);
  let cumulative = new Decimal(0);
  return rows.map((row, i) => {
    cumulative = cumulative.plus(weights[i]);
    const target = roundMoney(withheld.times(cumulative).div(net));
    const part = target.minus(applied);
    applied = target;
    return { ...row, whtAmount: part.toFixed(precision(currency)), whtRate: (ratePercent ? decimal(ratePercent).div(100) : withheld.div(net)).toFixed(8) };
  }) as Prisma.InputJsonArray;
}

interface Totals {
  currency?: string;
  total: Money; creditedAmount?: Money; taxAmount?: Money; withholdingAmount?: Money; pendingChequeAmount?: Money;
  paidAmount?: Money | null; status?: string;
}

export function balances(invoice: Totals) {
  const gross = decimal(invoice.total);
  const withheld = decimal(invoice.withholdingAmount);
  const net = gross.minus(withheld).minus(decimal(invoice.creditedAmount));
  const pending = decimal(invoice.pendingChequeAmount);
  const paid = invoice.status === 'PAID' && invoice.paidAmount == null ? net : decimal(invoice.paidAmount);
  const due = ['VOID', 'PAID'].includes(invoice.status ?? '') ? new Decimal(0) :
    Decimal.max(0, net.minus(pending).minus(paid));
  return {
    grossTotal: gross.toFixed(precision(invoice.currency)), vatAmount: decimal(invoice.taxAmount).toFixed(precision(invoice.currency)),
    withholdingAmount: withheld.toFixed(precision(invoice.currency)), netPayableAmount: net.toFixed(precision(invoice.currency)),
    pendingChequeAmount: pending.toFixed(precision(invoice.currency)), outstandingAmount: due.toFixed(precision(invoice.currency)),
  };
}

export function createWithholdingService(prisma: FinancePrisma) {
  return {
    list: (tenantId: string) => prisma.withholdingTaxRule.findMany({
      where: { tenantId }, orderBy: { createdAt: 'desc' },
    }),
    create: (tenantId: string, actor: string, data: Scope & { ratePercent: string }) =>
      prisma.$transaction(async tx => {
        const scope = taxScope(data);
        // One writer per tenant even when every scope column is nullable.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wht:' + tenantId}, 0))`;
        if (scope.legalEntityId && !await tx.legalEntity.findFirst({
          where: { tenantId, id: scope.legalEntityId, isActive: true }, select: { id: true },
        })) throw new NotFoundError('LegalEntity', scope.legalEntityId);
        const rate = new Decimal(data.ratePercent);
        if (rate.lt(0) || rate.gt(100) || rate.dp() > 4) throw new BusinessRuleError('Invalid withholding rate');
        const prior = await tx.withholdingTaxRule.findFirst({ where: { tenantId, ...scope, active: true } });
        if (prior) {
          if (rate.eq(prior.ratePercent.toString())) return prior;
          throw new ConflictError('WithholdingTaxRule', 'deactivate the active rule for this scope first');
        }
        return tx.withholdingTaxRule.create({ data: {
          ...scope, tenantId, createdBy: actor, ratePercent: rate.toFixed(4),
        } });
      }),
    setActive: (tenantId: string, id: string, active: boolean) =>
      prisma.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wht:' + tenantId}, 0))`;
        const rule = await tx.withholdingTaxRule.findFirst({ where: { tenantId, id } });
        if (!rule) throw new NotFoundError('WithholdingTaxRule', id);
        if (active && await tx.withholdingTaxRule.findFirst({
          where: { tenantId, ...taxScope(rule), active: true, id: { not: id } },
        })) throw new ConflictError('WithholdingTaxRule', 'another rule is active for this scope');
        return tx.withholdingTaxRule.update({ where: { id, tenantId }, data: { active } });
      }),
  };
}
