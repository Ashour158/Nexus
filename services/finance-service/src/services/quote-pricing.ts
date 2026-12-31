import { catalogPrices, productAvailability } from './product-window.js';
import { customerLabel } from './commercial-labels.js';
import { createHash } from 'node:crypto';
import { BusinessRuleError, callInternalService } from '@nexus/service-utils';
import type { Quote, Prisma } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { evaluateMarginGuardrails, loadTenantMarginRules } from '../cpq/margin-guardrails.js';
import { computeQuoteMetrics, evaluateMatrix } from '../lib/approval-matrix.js';
import { resolveDiscountTier } from '../lib/discount-approval.js';
import { Money, check, precision, storable } from '../lib/settlement-engine.js';
import { quoteDiscount } from '@nexus/shared-types/quote-discount';

// Both CPQ routing and standalone discount requests must compare the same
// rounded amounts. A fractional rate increase may buy no additional minor unit.
export function proposedDiscount(quote: Pick<Quote, 'subtotal' | 'currency' | 'discountAmount'>, percent: number) {
  const { discountAmount, net } = quoteDiscount(Money, quote.subtotal.toString(), percent, quote.currency);
  return { discountAmount, net, increasesDiscount: discountAmount.gt(quote.discountAmount.toString()) };
}

export function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type Basis = Parameters<typeof computeQuoteMetrics>[0];
export async function approvalPolicy(db: FinancePrisma, tenantId: string, basis: Basis, marginRole?: string | null) {
  // Match the scale persisted by Quote.marginTotal before evaluating thresholds.
  const metrics = computeQuoteMetrics({ ...basis,
    marginTotal: basis.marginTotal == null ? null : new Money(String(basis.marginTotal)).toFixed(precision(String(basis.currency))),
  });
  const tiers = await db.quoteApprovalTier.findMany({ where: { tenantId, isActive: true }, orderBy: { level: 'asc' } });
  tiers.sort((a,b) => a.level - b.level || a.id.localeCompare(b.id));
  const matching = tiers.filter(t =>
    (t.minAmount != null || t.minDiscountPercent != null) &&
    (t.minAmount == null || metrics.amount >= Number(t.minAmount)) &&
    (t.minDiscountPercent == null || metrics.discountPct >= Number(t.minDiscountPercent)));
  const matrix = await db.approvalMatrixRule.findMany({ where: { tenantId, object: 'quote', isActive: true } });
  matrix.sort((a,b) => a.level - b.level || a.id.localeCompare(b.id));
  const steps = evaluateMatrix(matrix, metrics);
  const band = resolveDiscountTier(metrics.discountPct);
  const requiredApprovers = [...new Set([
    ...matching.map(t => t.approverRole),
    ...steps.flatMap(s => s.approverChain.length ? s.approverChain : [s.approverRole]),
    marginRole,
  ].filter((a): a is string => !!a))];
  const level = Math.max(band.required ? 1 : 0, ...matching.map(t => t.level), steps.length, requiredApprovers.length);
  const reasons = [
    ...matching.map(t => 'Approval tier: ' + t.name),
    ...steps.map(s => 'Approval matrix: ' + s.ruleName),
    ...(band.required ? ['Discount tier: ' + band.tier] : []),
  ];
  const marginRules = await loadTenantMarginRules(db, tenantId);
  const policyVersion = createHash('sha256').update(JSON.stringify([
    'quote-policy-v1', tenantId, tiers, matrix, marginRules, band, metrics, marginRole ?? null,
  ])).digest('hex');
  return { metrics, level, policyVersion, requiredApprovers, steps, discountTier: band.tier,
    marginRole: marginRole ?? null, reasons };
}

export async function currentPolicy(db: FinancePrisma, tenantId: string, quote: Quote) {
  const snapshot = fields(quote.pricingBreakdown);
  const policy = await approvalPolicy(db, tenantId, quote,
    typeof snapshot.marginRole === 'string' ? snapshot.marginRole : null);
  if (snapshot.policyVersion && snapshot.policyVersion !== policy.policyVersion) {
    throw new BusinessRuleError('Approval policy or commercial terms changed. Reprice and submit a fresh revision.');
  }
  return policy;
}

// Allocate a document concession across taxable and exempt items. Rounded
// cumulative shares ensure that the last cent appears on exactly one line.
export function discountLines(quote: Pick<Quote, 'lineItems' | 'currency' | 'subtotal'>, discount: string) {
  const rows = quote.lineItems;
  check(Array.isArray(rows) && rows.length, 'Reprice this quote before editing the discount.');
  const gross = new Money(quote.subtotal.toString()), requested = new Money(discount);
  check(gross.gt(0) && requested.gte(0) && requested.lte(gross), 'Discount must lie within the gross subtotal.');
  const scale = precision(quote.currency);
  let basis = new Money(0), allocated = new Money(0), tax = new Money(0);
  const lines = rows.map(value => {
    const row = fields(value);
    const quantity = Number(row.quantity);
    const list = new Money(String(row.listPrice ?? -1)), rate = new Money(String(row.taxPercent ?? 0));
    check(Number.isSafeInteger(quantity) && quantity > 0 && list.gte(0) && rate.gte(0) && rate.lte(100) &&
      (row.taxPercent != null || !Number(row.taxAmount)), 'Reprice lines with missing list prices or tax rates.');
    const lineGross = list.times(quantity).toDP(scale);
    basis = basis.plus(lineGross);
    const target = requested.times(basis).div(gross).toDP(scale);
    const share = target.minus(allocated);
    allocated = target;
    const net = lineGross.minus(share), lineTax = net.times(rate).div(100).toDP(scale);
    tax = tax.plus(lineTax);
    return { ...row, productId: String(row.productId ?? ''), productName: String(row.productName ?? row.description ?? ''),
      quantity, listPrice: list.toNumber(), unitPrice: net.div(quantity).toNumber(),
      discountAmount: share.div(quantity).toNumber(), discountPercent: lineGross.gt(0) ? share.times(100).div(lineGross).toNumber() : 0,
      total: net.toNumber(), lineTotal: net.toNumber(), taxPercent: rate.toNumber(), taxAmount: lineTax.toNumber() };
  });
  check(basis.eq(gross) && allocated.eq(requested), 'Reprice this quote. Its lines do not reconcile to the gross subtotal.');
  const net = gross.minus(requested);
  return { lines, net, discountAmount: storable(requested, quote.currency), taxAmount: storable(tax, quote.currency),
    total: storable(net.plus(tax), quote.currency) };
}

export async function repriceDiscount(db: FinancePrisma, tenantId: string, quote: Quote, amount: string) {
  const { lines, net, ...money } = discountLines(quote, amount);
  const ids = lines.map(line => line.productId).filter(Boolean);
  const products = await db.product.findMany({
    where: { tenantId, isActive: true, id: { in: ids } },
    select: { id: true, category: true, cost: true, currency: true, customFields: true, pricingRules: true },
  });
  const nativeIds = products.filter(p => p.currency === quote.currency).map(p => p.id);
  const vendors = nativeIds.length ? await db.vendorProduct.findMany({
    where: { tenantId, currency: quote.currency, productId: { in: nativeIds }, isActive: true },
    orderBy: [{ isPreferred: 'desc' }, { id: 'asc' }], select: { productId: true, costPrice: true },
  }) : [];
  const costs = new Map<string, InstanceType<typeof Money> | null>();
  const floors = new Map<string, number>();
  const account = products.some(p => p.currency === quote.currency && Array.isArray(p.pricingRules) &&
    p.pricingRules.some(rule => fields(rule).type === 'FLOOR'))
    ? await db.account.findFirst({ where: { tenantId, id: quote.accountId }, select: { tier: true } })
    : null;
  for (const product of products) {
    check(!productAvailability(product.customFields), 'A product is outside its sales window. Reprice this quote.');
    // Alternate offers have an independent cost basis, even when a local vendor exists.
    if (product.currency !== quote.currency) {
      const offer = catalogPrices(product.customFields, product.currency).find(p => p.currency === quote.currency);
      check(offer && !productAvailability(offer), 'A currency offer is no longer available. Reprice this quote.');
      costs.set(product.id, new Money(offer.cost));
      floors.set(product.id, offer.floor);
    } else {
      const rules = Array.isArray(product.pricingRules) ? product.pricingRules : [];
      const limits = fields(fields(rules.find(rule => fields(rule).type === 'FLOOR')).floors);
      const floor = limits[account?.tier ?? ''] ?? limits.DEFAULT;
      if (typeof floor === 'number') floors.set(product.id, floor);
      const cost = vendors.find(v => v.productId === product.id)?.costPrice ?? product.cost;
      costs.set(product.id, cost == null ? null : new Money(cost.toString()));
    }
  }
  const margin = evaluateMarginGuardrails({
    rules: await loadTenantMarginRules(db, tenantId), subtotal: net,
    legalEntityId: String(fields(quote.customFields).legalEntityId ?? '') || null, priceBookId: quote.priceBookId,
    lines: lines.map(line => {
      const product = products.find(p => p.id === line.productId);
      check(!line.productId || product, 'A product is no longer available. Reprice this quote.');
      return { ...line, productCategory: product?.category, lineRevenue: new Money(line.total),
        unitCost: costs.get(line.productId) ?? null };
    }),
  });
  const policy = await approvalPolicy(db, tenantId, { ...money, subtotal: quote.subtotal,
    currency: quote.currency, marginTotal: margin.marginTotal }, margin.approverRole);
  // An edited discount is a manual concession, just like a unit-price
  // override in the builder. Compare extended amounts before rounding units.
  const belowFloor = lines.filter(line => new Money(line.total).lt(
    new Money(floors.get(line.productId) ?? 0).times(line.quantity)));
  const approvalRequired = quote.approvalRequired || policy.level > 0 || margin.floorBreached || belowFloor.length > 0;
  return {
    ...money, lineItems: lines, marginTotal: margin.marginTotal ?? null,
    baseTotal: quote.exchangeRate ? quote.exchangeRate.times(money.total).toFixed(precision(quote.baseCurrency ?? 'USD')) : null,
    approvalRequired, requiredApprovalLevel: Math.max(policy.level, quote.requiredApprovalLevel ?? 0, approvalRequired ? 1 : 0),
    approvalLevel: 0, approvalStatus: null, approvedAt: null, approvedById: null,
    pricingBreakdown: { ...fields(quote.pricingBreakdown), approvalRequestId: null, approvalVersion: null,
      approvedDecision: null, ...policy, approvalReasons: [...margin.breachReasons, ...policy.reasons,
        ...belowFloor.map(line => 'Below minimum price for ' + line.productName)],
      marginPercent: margin.marginPercent ?? null } as Prisma.InputJsonObject,
  };
}

export function canSubmitQuote(quote: Quote): boolean {
  if (quote.status === 'DRAFT') return true;
  if (quote.status !== 'PENDING_APPROVAL') return false;
  const info = fields(quote.pricingBreakdown);
  // Recover pre-binding pending quotes without replacing active discount decisions.
  return !info.discountRequestId && (quote.approvalStatus === 'REQUEST_FAILED' ||
    !info.approvalRequestId || info.approvalVersion !== quote.version);
}

export async function requestQuoteDecision(tenantId: string, quote: Quote, requestedBy: string, version: number) {
  const snapshot = fields(quote.pricingBreakdown);
  const metrics = computeQuoteMetrics(quote);
  // Preserve the submitted revision for the assigned reviewer without granting
  // access to another team's account, live quote, or internal product costs.
  const customerName = await customerLabel(tenantId, quote.accountId);
  const reviewLines = approvalLines(quote.lineItems);
  const response = await callInternalService<{ data?: { id?: string } }>({
    service: 'approval-service', baseUrl: process.env.APPROVAL_SERVICE_URL ?? 'http://localhost:3014',
    path: '/api/v1/internal/approval/requests', method: 'POST', tenantId, timeoutMs: 5000,
    body: { module: 'quote', recordId: quote.id, requestedBy, data: {
      entityType: 'quote', entityId: quote.id, quoteVersion: version, quoteNumber: quote.quoteNumber,
      customerName, reviewLines, taxAmount: quote.taxAmount?.toString(),
      total: quote.total.toString(), quoteName: quote.name, accountId: quote.accountId, subtotal: quote.subtotal.toString(),
      ownerId: quote.ownerId, policyVersion: snapshot.policyVersion,
      discountAmount: quote.discountAmount.toString(), marginTotal: quote.marginTotal?.toString() ?? null,
      ...metrics, discountPercent: metrics.discountPct, amountExact: quote.total.toString(),
      requiredApprovalLevel: Math.max(1, quote.requiredApprovalLevel ?? 0),
      requiredApprovers: snapshot.requiredApprovers ?? [], discountTier: snapshot.discountTier,
      reasons: snapshot.approvalReasons ?? [], reason: snapshot.reason ?? 'Quote review',
    } },
  }).catch((err: unknown) => {
    if (err instanceof Error && err.message.includes('APPROVER_UNRESOLVED')) {
      throw new BusinessRuleError('No eligible approver. Ask your administrator to check the manager or role assignment.');
    }
    if ((err as { status?: number })?.status === 404) {
      throw new BusinessRuleError('No matching approval workflow. Configure a quote policy and retry.');
    }
    throw err;
  });
  if (!response.data?.id) throw new BusinessRuleError('No matching approval workflow. Configure a quote policy and retry.');
  return response.data.id;
}

export function assertBoundDecision(quote: Quote, requestId?: string, actorId?: string) {
  const info = fields(quote.pricingBreakdown);
  check(requestId && info.approvalRequestId === requestId && info.approvalVersion === quote.version,
    'Approval decision does not match this quote revision.');
  check(actorId && actorId !== quote.ownerId && actorId !== 'approval-service', 'An independent named approver is required.');
}

export function approvalLines(items: unknown) {
  return Array.isArray(items) ? items.map(item => {
    const line = fields(item);
    return { name: String(line.productName || line.name || line.description || 'Item'),
      quantity: String(line.quantity ?? ''), unitPrice: String(line.unitPrice ?? line.listPrice ?? ''),
      total: String(line.lineTotal ?? line.total ?? '') };
  }) : [];
}
