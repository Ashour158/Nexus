import { resolveAccountTax } from '../lib/account-tax.js';
import { z } from 'zod';
import { NotFoundError } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';
import { checkDocumentCurrency, check, dayNumber, Money, numeric, precision, recurringCharge, storable, uplift } from '../lib/settlement-engine.js';
import { recordSettlement, type SettlementTx } from '../lib/settlement-events.js';
import { allocateDocumentNumber } from '../lib/document-sequence.js';

export const termsBody = z.object({
  renewalNoticeDays: z.number().int().min(0).max(3650),
  annualUpliftPct: numeric, autoRenew: z.boolean(), dealId: z.string().cuid(),
}).strict();

export const amendmentBody = z.object({
  productId: z.string().cuid(), planName: z.string().trim().min(1).max(200),
  quantity: z.number().int().positive().max(2_147_483_647), unitPrice: numeric,
  effectiveDate: z.string().datetime({ offset: true }), billingPeriodStart: z.string().datetime({ offset: true }),
  billingPeriod: z.enum(['MONTHLY', 'QUARTERLY', 'ANNUAL']).default('ANNUAL'),
}).strict();

async function contractForUpdate(tx: SettlementTx, tenantId: string, id: string) {
  await tx.$queryRaw`SELECT id FROM "Contract" WHERE "tenantId"=${tenantId} AND id=${id} FOR UPDATE`;
  const row = await tx.contract.findFirst({ where: { tenantId, id, deletedAt: null } });
  if (!row) throw new NotFoundError('Contract', id);
  checkDocumentCurrency(row.currency);
  return row;
}

export async function saveRenewalTerms(
  db: FinancePrisma, tenantId: string, actorId: string, id: string,
  input: z.infer<typeof termsBody>, authorization?: string
) {
  check(authorization, 'Sign in to verify the renewal deal.');
  const base = (process.env.CRM_SERVICE_URL ?? 'http://localhost:3001').replace(/\/$/, '').replace(/\/api\/v1$/, '');
  const res = await fetch(base + '/api/v1/deals/' + encodeURIComponent(input.dealId), {
    headers: { authorization, 'x-tenant-id': tenantId }, signal: AbortSignal.timeout(8000), redirect: 'error',
  });
  const response = await res.json().catch(() => null);
  const deal = response?.data;
  check(res.ok && response?.success === true && deal?.id === input.dealId && deal.tenantId === tenantId,
    'The renewal deal could not be verified.');
  return db.$transaction(async tx => {
    const contract = await contractForUpdate(tx, tenantId, id);
    check(deal.accountId === contract.accountId, 'The renewal deal belongs to another account.');
    uplift('0', input.annualUpliftPct, contract.currency);
    const { dealId, ...values } = input;
    const updated = await tx.contract.update({
      where: { id_tenantId: { id, tenantId } },
      data: { ...values, renewalDealId: dealId, version: { increment: 1 } },
    });
    await recordSettlement(tx, tenantId, actorId, 'contract.updated', id, { contractId: id, ...input });
    return updated;
  });
}

function fields(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, string> : {};
}

/** Charge only the increase for an upgrade. Preserve the recurring adjustment
 * separately so renewal prices never use the smaller prorated amount. */
export async function coTermSubscription(
  db: FinancePrisma, tenantId: string, actorId: string, id: string, input: z.infer<typeof amendmentBody>
) {
  return db.$transaction(async tx => {
    const master = await contractForUpdate(tx, tenantId, id);
    check(master.status === 'ACTIVE' && master.endDate && master.startDate, 'Choose an active contract with start and end dates.');
    const start = new Date(input.billingPeriodStart), effective = new Date(input.effectiveDate);
    check(dayNumber(start) >= dayNumber(master.startDate), 'Billing period starts before the contract.');
    const product = await tx.product.findFirst({ where: { id: input.productId, tenantId, isActive: true } });
    check(product && product.currency === master.currency, 'Choose an active product in the contract currency.');
    const old = await tx.subscription.findFirst({
      where: { tenantId, accountId: master.accountId, productId: input.productId },
    });
    check(!old || (old.contractId === id && old.status === 'ACTIVE' && old.currency === master.currency &&
      old.billingPeriod === input.billingPeriod && effective >= old.startDate), 'Subscription is not eligible for this amendment.');
    const unitPrice = storable(new Money(input.unitPrice), master.currency);
    const full = new Money(unitPrice).times(input.quantity);
    const previous = old ? new Money(old.unitPrice.toString()).times(old.quantity) : new Money(0);
    const difference = full.minus(previous);
    check(difference.gt(0), 'Choose a new product or increase the subscription value.');
    const months = { MONTHLY: 1, QUARTERLY: 3, ANNUAL: 12 }[input.billingPeriod];
    const proration = recurringCharge(start, effective, master.endDate, months, difference.toString(), master.currency);
    const prior = fields(old?.customFields);
    const scale = precision(master.currency);
    const renewalDelta = new Money(prior.renewalDelta ?? 0).plus(difference).toFixed(scale);
    const change = {
      planName: input.planName, quantity: input.quantity, unitPrice, endDate: master.endDate,
      mrr: full.div(months).toFixed(scale), arr: full.times(12).div(months).toFixed(scale),
      customFields: { ...prior, renewalDelta, ...proration, effectiveDate: input.effectiveDate, billingPeriodStart: input.billingPeriodStart },
    };
    const subscription = old
      ? await tx.subscription.update({ where: { id_tenantId: { id: old.id, tenantId } }, data: change })
      : await tx.subscription.create({ data: {
        ...change, tenantId, contractId: id, accountId: master.accountId, currency: master.currency,
        productId: input.productId, billingPeriod: input.billingPeriod, startDate: effective, billingDay: effective.getUTCDate(),
      } });
    await recordSettlement(tx, tenantId, actorId, 'contract.updated', id, {
      contractId: id, subscriptionId: subscription.id, productId: input.productId,
      endDate: master.endDate.toISOString(), renewalDelta, ...proration,
    });
    return { subscription, ...proration };
  });
}

export async function generateRenewal(
  db: FinancePrisma, tenantId: string, actorId: string, id: string, now = new Date(), owners?: string[]
) {
  return db.$transaction(async tx => {
    const contract = await contractForUpdate(tx, tenantId, id);
    if (owners && !owners.includes(contract.ownerId)) throw new NotFoundError('Contract', id);
    const end = contract.endDate;
    check(contract.status === 'ACTIVE' && end, 'An active contract and expiry date are required.');
    const existing = await tx.quote.findFirst({ where: { tenantId, renewalContractId: id, renewalFor: end } });
    if (existing && owners && !owners.includes(existing.ownerId)) throw new NotFoundError('Contract', id);
    if (existing) return existing;
    const days = dayNumber(end) - dayNumber(now);
    check(days >= 0 && days <= contract.renewalNoticeDays, 'Outside the renewal notice window.');
    check(actorId !== 'settlement-worker' || contract.autoRenew, 'Automatic renewal is disabled.');
    check(contract.renewalDealId, 'Link a verified deal before generating a renewal.');
    const additions = await tx.subscription.findMany({
      where: { tenantId, contractId: id, status: 'ACTIVE', endDate: end }, select: { customFields: true, billingPeriod: true },
    });
    const renewedUntil = new Date(end.getTime() + contract.renewalTermDays * 86_400_000);
    const basis = additions.reduce((sum, row) => {
      const delta = fields(row.customFields).renewalDelta ?? '0';
      const months = row.billingPeriod === 'MONTHLY' ? 1 : row.billingPeriod === 'QUARTERLY' ? 3 : 12;
      // Stored deltas are per billing period, including pre-existing amendments.
      if ([365, 366].includes(contract.renewalTermDays)) return sum.plus(new Money(delta).times(12 / months));
      return sum.plus(recurringCharge(end, end, renewedUntil, months, delta, contract.currency).charge);
    }, new Money(contract.totalValue.toString()));
    const subtotal = uplift(basis.toString(), contract.annualUpliftPct.toString(), contract.currency);
    const account = await tx.account.findFirst({
      where: { tenantId, id: contract.accountId }, select: { taxZoneId: true, country: true },
    });
    const { taxRate } = await resolveAccountTax(tx, tenantId, contract.accountId, account);
    const scale = precision(contract.currency);
    const fraction = new Money(taxRate ?? 0);
    const taxAmount = new Money(subtotal).times(fraction).toFixed(scale);
    const total = new Money(subtotal).plus(taxAmount).toFixed(scale);
    check(new Money(total).gt(0), 'Renewal requires a positive contract value.');
    const year = now.getUTCFullYear();
    const sequence = await allocateDocumentNumber(tx, tenantId, 'renewal-quote', String(year));
    const name = 'Renewal · ' + contract.name;
    const line = {
      id: contract.id, productName: contract.name, description: name, quantity: 1,
      listPrice: subtotal, unitPrice: subtotal, total: subtotal, lineTotal: subtotal, discountPercent: 0,
      taxPercent: fraction.times(100).toNumber(), taxAmount,
    };
    // A zero-day notice still allows review through the end of that UTC day.
    const validUntil = new Date((dayNumber(end) + 1) * 86_400_000 - 1);
    const quote = await tx.quote.create({ data: {
      tenantId, accountId: contract.accountId, ownerId: contract.ownerId, dealId: contract.renewalDealId,
      renewalContractId: id, renewalFor: end, currency: contract.currency, name,
      quoteNumber: 'REN-' + year + '-' + String(sequence).padStart(6, '0'), status: 'DRAFT',
      validUntil, expiresAt: validUntil, total, subtotal, taxAmount, lineItems: [line], terms: contract.terms,
      // Require review and repricing before any outbound communication.
      approvalRequired: true, requiredApprovalLevel: 1,
      customFields: {
        contractId: id, approvalPolicyId: 'default-cpq-approval', annualUpliftPct: contract.annualUpliftPct.toString(), renewalBasis: basis.toFixed(scale),
        startDate: end.toISOString(), endDate: renewedUntil.toISOString(),
      },
    } });
    await tx.quoteRevision.create({ data: {
      tenantId, quoteId: quote.id, version: quote.version, status: quote.status, reason: 'RENEWAL',
      createdById: actorId, snapshot: { total, subtotal, taxAmount, currency: contract.currency, lineItems: [line], contractId: id },
    } });
    const payload = {
      contractId: id, quoteId: quote.id, dealId: quote.dealId, accountId: quote.accountId,
      currency: quote.currency, total: new Money(total).toNumber(), totalExact: total,
    };
    await recordSettlement(tx, tenantId, actorId, 'contract.renewing', id, payload);
    await recordSettlement(tx, tenantId, actorId, 'quote.created', quote.id, payload);
    return quote;
  });
}
