import { createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { currentDeskSeats, runInTenantScope } from '@nexus/service-utils';
import type { FastifyBaseLogger } from 'fastify';
import type { FinancePrisma } from '../prisma.js';
import type { Prisma, DeskUnitDispatch } from '../../../../node_modules/.prisma/finance-client/index.js';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const grants = z.array(z.object({
  rosterDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  pairId: id, epoch: z.number().int().positive().max(2147483647),
  secret: z.string().refine(s => Buffer.byteLength(s.trim()) >= 32),
  expiresAt: z.string().datetime(), crmTenantId: id, deskTenantId: id,
  deskOrigin: z.string().url().refine(s => {
    try { return s.startsWith('https://') && new URL(s).origin === s; } catch { return false; }
  }),
  links: z.array(z.object({
    accountId: id, confirmed: z.literal(true), crmActors: z.array(id), scopes: z.array(z.literal('units')),
  })),
}));

function pairs() {
  try { return grants.parse(JSON.parse(process.env.NEXUS_DESK_ASSETS || '[]')); }
  catch { return []; }
}

function grant(tenantId: string, accountId: string, actorId: string) {
  const all = pairs();
  const links = all.filter(pair => pair.crmTenantId === tenantId)
    .flatMap(pair => pair.links.filter(link => link.accountId === accountId).map(link => ({ link, pair })));
  if (links.length !== 1) return;
  const { link, pair } = links[0]!;
  if (!currentDeskSeats(pair, link)?.crmActors.includes(actorId) || !link.scopes.includes('units') || Date.parse(pair.expiresAt) <= Date.now()) return;
  if (all.filter(other => pair.pairId === other.pairId || pair.secret === other.secret).length !== 1) return;
  return pair;
}

// Authorize enrollment when the delivery is recorded. Never backfill local-only
// history by installing a connector later. Retirements inherit the original pair.
export async function enqueueAsset(tx: Prisma.TransactionClient,
  data: { tenantId: string; accountId: string; orderId: string; actorId: string; unitId: string;
    action: 'ACCEPTED' | 'RETURNED' | 'SWAPPED' }, previous?: DeskUnitDispatch | null) {
  const pair = data.action === 'ACCEPTED' ? grant(data.tenantId, data.accountId, data.actorId) : previous;
  if (!pair) return;
  const { pairId, epoch, deskTenantId, deskOrigin } = pair;
  await tx.deskUnitDispatch.create({ data: { ...data, pairId, epoch, deskTenantId, deskOrigin, nextAt: new Date(), predecessor: previous?.id } });
}

export async function dispatchAssets(db: FinancePrisma, tenantId: string, send = fetch) {
  const due = await db.deskUnitDispatch.findMany({
    where: { tenantId, status: { in: ['PENDING', 'RETRY'] }, nextAt: { lte: new Date() } },
    orderBy: [{ nextAt: 'asc' }, { id: 'asc' }], take: 25,
  });
  let failed = 0;
  for (const job of due) {
    const where = { tenantId, id: job.id, attempts: job.attempts, status: job.status };
    const lease = await db.deskUnitDispatch.updateMany({ where, data: {
      attempts: { increment: 1 }, nextAt: new Date(Date.now() + 60_000),
    } });
    if (!lease.count) continue;
    const owned = { ...where, attempts: job.attempts + 1 };
    try {
      if (job.predecessor && !await db.deskUnitDispatch.findFirst({
        where: { tenantId, id: job.predecessor, status: 'SENT', accountId: job.accountId, pairId: job.pairId },
      })) throw new Error('Pending predecessor');
      const { accountId, orderId, actorId, action, unitId, pairId, epoch } = job;
      const unit = await db.deliveredUnit.findFirst({
        where: { tenantId, id: unitId, fulfillment: { tenantId, orderId, order: { tenantId, accountId } } },
      });
      const pair = grant(tenantId, accountId, actorId);
      if (!unit || !pair || pair.pairId !== pairId || pair.epoch !== epoch ||
        pair.deskTenantId !== job.deskTenantId || pair.deskOrigin !== job.deskOrigin) throw new Error('Grant unavailable');
      const body = JSON.stringify({
        pairId, epoch, actorId, requestId: randomUUID(), issuedAt: new Date().toISOString(),
        operation: 'order.units.' + action.toLowerCase(), accountId,
        payload: {
          eventId: job.id, action, unitId, accountId, orderId, fulfillmentId: unit.fulfillmentId,
          lineId: unit.lineId, manufacturer: unit.manufacturer, serialNumber: unit.serialNumber,
          productId: unit.productId, site: unit.site, acceptedAt: unit.acceptedAt.toISOString(),
          warrantyUntil: unit.warrantyUntil?.toISOString() ?? null, maintenanceIntervalDays: unit.maintenanceIntervalDays,
          ...(action === 'SWAPPED' && { replacesUnitId: unit.replacesUnitId, occurredAt: unit.acceptedAt.toISOString() }),
          ...(action === 'RETURNED' && { occurredAt: unit.retiredAt?.toISOString() }),
        },
      });
      const response = await send(pair.deskOrigin + '/api/v1/assets/crm/units', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), body,
        headers: { 'content-type': 'application/json', 'x-tenant-id': pair.deskTenantId,
          'x-nexus-signature': createHmac('sha256', pair.secret).update(body).digest('hex') },
      });
      if (!response.ok) throw new Error('Desk unavailable');
      const result = z.object({ eventId: z.literal(job.id), unitId: z.literal(unitId),
        status: z.literal(action === 'RETURNED' ? 'RETURNED' : 'ACTIVE'), assetId: z.string().min(1).max(150),
      }).parse(await response.json());
      await db.deskUnitDispatch.updateMany({ where: owned, data: {
        status: 'SENT', sentAt: new Date(), assetId: result.assetId,
      } });
    } catch {
      failed++;
      await db.deskUnitDispatch.updateMany({ where: owned, data: {
        status: 'RETRY', nextAt: new Date(Date.now() + Math.min(900, 5 * 2 ** job.attempts) * 1000),
      } });
    }
  }
  return failed;
}

export function startDeskAssets(db: FinancePrisma, log: Pick<FastifyBaseLogger, 'warn'>) {
  if (!process.env.NEXUS_DESK_ASSETS) return async () => {};
  let active: Promise<void> | undefined;
  let running = true;
  async function run() {
    const tenants = new Set(pairs().map(p => p.crmTenantId));
    if (!tenants.size) log.warn('No valid Desk asset grants configured');
    for (const tenantId of tenants) {
      if (!running) return;
      try {
        const failed = await runInTenantScope({ tenantId }, () => dispatchAssets(db, tenantId));
        if (failed) log.warn({ tenantId, failed }, 'Desk asset handoffs awaiting retry');
      } catch { log.warn({ tenantId }, 'Desk asset sweep failed'); }
    }
  }
  const timer = setInterval(() => {
    if (!active) active = run().finally(() => { active = undefined; });
  }, 15000);
  timer.unref();
  return async () => { running = false; clearInterval(timer); await active; };
}
