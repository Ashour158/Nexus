import type { FastifyBaseLogger } from 'fastify';
import { activeTenants, rawClientOf, runInTenantScope } from '@nexus/service-utils';
import type { PrismaClient } from '../../../../node_modules/.prisma/finance-client/index.js';
import type { FinancePrisma } from '../prisma.js';
import { dayNumber } from '../lib/settlement-engine.js';
import { runDueMilestones } from '../services/payment-schedules.service.js';
import { generateRenewal } from '../services/renewal-quotes.service.js';

type Log = Pick<FastifyBaseLogger, 'warn'>;
const actor = 'settlement-worker';

export async function sweepWorkspace(db: FinancePrisma, tenantId: string, log: Log, now: Date) {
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
    for (const source of ['PaymentMilestone', 'Contract']) {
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
