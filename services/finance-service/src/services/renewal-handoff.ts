import { BusinessRuleError, NotFoundError } from '@nexus/service-utils';
import type { Prisma, Contract } from '../../../../node_modules/.prisma/finance-client/index.js';
import { recordSettlement } from '../lib/settlement-events.js';
import { check, checkDocumentCurrency } from '../lib/settlement-engine.js';
import { fields } from './quote-pricing.js';

type Tx = Prisma.TransactionClient;
type Source = { tenantId: string; id: string; quoteId: string; expectedVersion: number; owners?: string[] };

export function guardRenewalFields(value: unknown) {
  if ('renewalHandoff' in fields(value)) throw new BusinessRuleError('Renewal evidence is assigned by the confirmed order.');
}

// Never copy mutable quote metadata into the next agreement. Derive dates from
// the locked term and net value from the order that committed the acceptance.
async function sourceForUpdate(tx: Tx, source: Source) {
  const { tenantId, id, quoteId, expectedVersion, owners } = source;
  await tx.$queryRaw`SELECT id FROM "Contract" WHERE "tenantId"=${tenantId} AND id=${id} FOR UPDATE`;
  const owner = owners ? { ownerId: { in: owners } } : {};
  const term = await tx.contract.findFirst({ where: { tenantId, id, deletedAt: null, ...owner } });
  if (!term) throw new NotFoundError('Contract', id);
  check(term.status === 'ACTIVE' && term.endDate && term.renewalDealId && term.renewalTermDays > 0,
    'A current signed term with a renewal deal is required.');
  checkDocumentCurrency(term.currency);
  const binding = { tenantId, ...owner, accountId: term.accountId, dealId: term.renewalDealId, currency: term.currency };
  const quote = await tx.quote.findFirst({ where: {
    ...binding, id: quoteId, renewalContractId: id, renewalFor: term.endDate, archivedAt: null, supersededById: null,
  } });
  if (!quote) throw new NotFoundError('Quote', quoteId);
  check(quote.version === expectedVersion && quote.status === 'CONVERTED' && quote.acceptedAt &&
    quote.contactId && quote.approvalStatus === 'APPROVED' && quote.approvedById && quote.approvedById !== quote.ownerId,
    'The current renewal must be reviewed, accepted and ordered.');
  await tx.$queryRaw`SELECT id FROM "SalesOrder" WHERE "tenantId"=${tenantId} AND "quoteId"=${quoteId} FOR UPDATE`;
  const orders = await tx.salesOrder.findMany({ where: {
    ...binding, quoteId, contactId: quote.contactId, status: { in: ['CONFIRMED', 'FULFILLING', 'FULFILLED', 'CLOSED'] },
    customFields: { path: ['sourceQuoteVersion'], equals: expectedVersion - 1 },
  }, take: 2 });
  const order = orders[0];
  check(order && orders.length === 1 && order.total.eq(quote.total) && order.taxAmount.eq(quote.taxAmount) &&
    order.total.gt(order.taxAmount), 'Reconcile the current order before preparing the renewal.');
  const startDate = term.endDate;
  const endDate = new Date(startDate.getTime() + term.renewalTermDays * 86_400_000);
  const totalValue = order.total.minus(order.taxAmount);
  return { term, quote, order, startDate, endDate, totalValue };
}

export async function prepareNextTerm(
  tx: Tx, source: Source & { actorId: string }, number: (tx: Tx, tenantId: string) => Promise<string>,
) {
  const { tenantId, actorId, id, quoteId, expectedVersion, owners } = source;
  const { term, quote, order, startDate, endDate, totalValue } = await sourceForUpdate(tx, source);
  const key = { tenantId, entity: 'contract', entityId: id, action: 'RENEWAL_HANDOFF', idempotencyKey: quoteId };
  const existing = await tx.cpqTransitionLedger.findFirst({ where: key });
  const select = { id: true, contractNumber: true, status: true };
  if (existing) {
    const prior = fields(existing.result);
    check(typeof prior.contractId === 'string' && prior.orderId === order.id, 'Reconcile the previous renewal order.');
    const contract = await tx.contract.findFirst({ where: {
      tenantId, id: prior.contractId, deletedAt: null, ...(owners && { ownerId: { in: owners } }),
    }, select });
    if (!contract) throw new NotFoundError('Renewal contract', id);
    return contract;
  }
  const contractNumber = await number(tx, tenantId);
  const clauses = fields(term.customFields).importantClauses;
  const draft = await tx.contract.create({ data: {
    tenantId, accountId: term.accountId, ownerId: term.ownerId, contractNumber, name: term.name,
    status: 'DRAFT', startDate, endDate, currency: term.currency, totalValue, terms: quote.terms,
    renewalTermDays: term.renewalTermDays, annualUpliftPct: term.annualUpliftPct, renewalNoticeDays: term.renewalNoticeDays,
    lineItems: [{ description: quote.name, quantity: 1, unitPrice: totalValue.toString() }],
    customFields: {
      preparedBy: actorId, ...(typeof clauses === 'string' && { importantClauses: clauses }),
      renewalHandoff: { id, quoteId, expectedVersion, orderId: order.id },
    },
  }, select });
  await tx.cpqTransitionLedger.create({ data: {
    ...key, actorId, source: 'settlement', status: 'COMPLETED', result: { contractId: draft.id, orderId: order.id },
  } });
  await recordSettlement(tx, tenantId, actorId, 'contract.created', draft.id, {
    contractId: draft.id, contractNumber, previousContractId: id, quoteId, orderId: order.id,
    accountId: term.accountId, totalValue: totalValue.toString(), currency: term.currency,
  });
  return draft;
}

export async function verifyTermForSigning(tx: Tx, draft: Contract) {
  const raw = fields(draft.customFields).renewalHandoff;
  if (raw === undefined) return;
  const { id, quoteId, expectedVersion, orderId } = fields(raw);
  check(typeof id === 'string' && typeof quoteId === 'string' && typeof expectedVersion === 'number',
    'Check the original renewal evidence before signing.');
  const { term, quote, order, startDate, endDate, totalValue } = await sourceForUpdate(tx, {
    tenantId: draft.tenantId, id, quoteId, expectedVersion,
  });
  check(order.id === orderId && term.accountId === draft.accountId && term.currency === draft.currency &&
    startDate.getTime() === draft.startDate?.getTime() && endDate.getTime() === draft.endDate?.getTime() &&
    quote.terms === draft.terms && totalValue.eq(draft.totalValue), 'The renewal order or terms changed. Review before signing.');
}
