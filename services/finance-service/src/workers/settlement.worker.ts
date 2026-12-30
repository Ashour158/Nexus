import { queueExpiringQuotes } from '../services/quote-expiring.js';
import { TOPICS } from '@nexus/kafka';
import { commercialAuthority } from '../consumers/approval.consumer.js';
import { balances } from '../services/withholding.service.js';
import { lockInvoice } from '../services/receipt-ledger.js';
import type { FastifyBaseLogger } from 'fastify';
import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';
import type { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { dayNumber, Money } from '../lib/settlement-engine.js';
import { runDueMilestones } from '../services/payment-schedules.service.js';
import { generateRenewal } from '../services/renewal-quotes.service.js';

type Log = Pick<FastifyBaseLogger, 'warn'>;
const actor = 'settlement-worker';

export async function sweepOverdue(db: FinancePrisma, tenantId: string, log: Log, now: Date) {
  // Fully covered cheques and failed locks can remain eligible for every
  // sweep. Advance by immutable ID even when none of the page changes status.
  const pageSize = 100;
  let after: string | undefined;
  for (;;) {
    const candidates: { id: string }[] = await db.invoice.findMany({
      where: {
        tenantId, status: { in: ['SENT', 'PARTIAL'] }, dueDate: { lt: now },
        ...(after ? { id: { gt: after } } : {}),
      },
      select: { id: true }, orderBy: { id: 'asc' }, take: pageSize,
    });
    for (const { id } of candidates) {
      try {
        await db.$transaction(async tx => {
          const invoice = await lockInvoice(tx, tenantId, id);
          if (!['SENT', 'PARTIAL'].includes(invoice.status) || !invoice.dueDate || invoice.dueDate >= now) return;
          const { outstandingAmount } = balances(invoice);
          if (!new Money(outstandingAmount).gt(0)) return;
          await tx.invoice.update({ where: { tenantId, id }, data: {
            status: 'OVERDUE', overdueAt: invoice.overdueAt ?? now,
          } });
          // Partial receipts may put the invoice back into PARTIAL. Notify once.
          if (invoice.overdueAt) return;
          await tx.outboxMessage.create({ data: {
            tenantId, topic: TOPICS.INVOICES, key: id, aggregateId: id, aggregateType: 'invoice',
            eventType: 'invoice.overdue', correlationId: 'invoice.overdue:' + id,
            headers: { eventType: 'invoice.overdue', source: 'finance-service', tenantId },
            payload: { invoiceId: id, accountId: invoice.accountId, previousStatus: invoice.status,
              overdueAt: now.toISOString(), dueDate: invoice.dueDate.toISOString(), currency: invoice.currency, outstandingAmount },
          } });
        });
      } catch (err) { log.warn({ err, tenantId, invoiceId: id }, 'Invoice overdue check failed'); }
    }
    if (candidates.length < pageSize) break;
    after = candidates[candidates.length - 1]!.id;
  }
}

export async function sweepWorkspace(db: FinancePrisma, tenantId: string, log: Log, now: Date) {
  try {
    const result = await commercialAuthority(db).expireQuotes({
      audit: { actor: { tenantId, userId: 'system', roles: ['SYSTEM'], permissions: ['*'] },
        requestId: 'quote-expiry:' + now.toISOString(), source: 'system' }, now,
    });
    if (result.failedCount) log.warn({ tenantId, failures: result.failures }, 'Quote expiry requires attention');
  } catch (err) { log.warn({ err, tenantId }, 'Quote expiry sweep failed'); }
  try { await queueExpiringQuotes(db, tenantId, now); }
  catch (err) { log.warn({ err, tenantId }, 'Quote reminder sweep failed'); }
  try { await sweepOverdue(db, tenantId, log, now); }
  catch (err) { log.warn({ err, tenantId }, 'Invoice overdue sweep failed'); }
  const pending = await db.paymentSchedule.findMany({
    where: {
      tenantId, orderId: { not: null }, acceptedAt: { not: null },
      milestones: { some: { tenantId, invoiceId: null, dueAt: { lte: now } } },
    },
    select: { orderId: true },
  });
  for (const { orderId } of pending) {
    if (!orderId) continue;
    try { await runDueMilestones(db, tenantId, orderId, actor, now); }
    catch (err) { log.warn({ err, tenantId, orderId }, 'Milestone remains pending'); }
  }
  const contracts = await db.contract.findMany({
    where: {
      tenantId, autoRenew: true, status: 'ACTIVE', deletedAt: null,
      endDate: { gte: new Date(dayNumber(now) * 86_400_000) },
    },
    select: { id: true, endDate: true, renewalNoticeDays: true },
  });
  for (const { id, endDate, renewalNoticeDays } of contracts) {
    if (!endDate || dayNumber(endDate) - dayNumber(now) > renewalNoticeDays) continue;
    try { await generateRenewal(db, tenantId, actor, id, now); }
    catch (err) { log.warn({ err, tenantId, contractId: id }, 'Renewal quote requires attention'); }
  }
}

export function startSettlementWorker(db: FinancePrisma, log: Log, raw: PrismaClient) {
  async function tick() {
    const now = new Date();
    const tenants = new Set<string>();
    // Only tenant enumeration uses the raw health connection. Every business
    // query, including scheduling reads, runs on the RLS-bound client.
    for (const source of ['PaymentMilestone', 'Contract', 'Quote', 'Invoice']) {
      try {
        for (const id of await activeTenants(rawClientOf(raw), source)) tenants.add(id);
      } catch (err) { log.warn({ err, source }, 'Could not discover settlement workspaces'); }
    }
    for (const tenantId of tenants) {
      try {
        await runInTenantScope({ tenantId }, () => sweepWorkspace(db, tenantId, log, now));
      } catch (err) { log.warn({ err, tenantId }, 'Settlement sweep failed'); }
    }
  }

  let active: Promise<void> | undefined;
  const run = () => {
    if (!active) active = tick().catch(err => log.warn({ err }, 'Settlement tick failed')).finally(() => { active = undefined; });
  };
  const timer = setInterval(run, 60_000);
  timer.unref();
  run();
  return async () => { clearInterval(timer); await active; };
}
