import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { NexusError, runInTenantScope } from '@nexus/service-utils';
import type { CrmPrisma } from '../prisma.js';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const uuid = z.string().uuid();
const grants = z.array(
  z.object({
    pairId: id,
    epoch: z.number().int().positive().max(2147483647),
    secret: z.string().refine((s) => Buffer.byteLength(s.trim()) >= 32),
    expiresAt: z.string().datetime(),
    crmTenantId: id,
    deskTenantId: id,
    deskOrigin: z
      .string()
      .url()
      .refine((s) => {
        try {
          const u = new URL(s);
          return u.protocol === 'https:' && u.origin === s;
        } catch {
          return false;
        }
      }),
    links: z.array(
      z.object({
        accountId: id,
        confirmed: z.literal(true),
        crmActors: z.array(id),
        deskActors: z.array(id),
        scopes: z.array(z.enum(['account', 'referral', 'summary', 'create'])),
      }),
    ),
  }),
);
const envelope = z
  .object({
    pairId: id,
    epoch: z.number().int().positive(),
    actorId: id,
    accountId: id,
    requestId: uuid,
    issuedAt: z.string().datetime(),
    operation: z.enum(['account', 'referral']),
    payload: z.unknown(),
  })
  .strict();
const referral = z.object({ intentId: uuid, caseId: id, reason: z.string().trim().min(1).max(500) }).strict();
export const createCase = z
  .object({
    intentId: uuid,
    subject: z.string().trim().min(3).max(150),
    description: z.string().trim().min(1).max(3000),
    priority: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  })
  .strict();
export const pageQuery = z
  .object({
    page: z.coerce.number().int().min(1).max(10000).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(10),
  })
  .strict();
const ticket = z.object({
  id,
  number: z.union([z.number().int(), z.string().max(80)]),
  status: id,
  priority: id,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export class BridgeError extends NexusError {
  constructor(statusCode: number) {
    super('DESK_BRIDGE', 'Desk connection unavailable', statusCode);
  }
}
function check(condition: unknown, code = 403): asserts condition {
  if (!condition) throw new BridgeError(code);
}
export function connection(tenantId: string, accountId: string) {
  const raw = process.env.NEXUS_DESK_BRIDGE;
  if (!raw) return;
  let pairs;
  try {
    pairs = grants.parse(JSON.parse(raw));
  } catch {
    throw new BridgeError(503);
  }
  const matches = pairs
    .filter((p) => p.crmTenantId === tenantId)
    .flatMap((pair) => pair.links.filter((l) => l.accountId === accountId).map((link) => ({ pair, link })));
  if (!matches.length) return;
  check(matches.length === 1);
  const active = matches[0]!;
  check(pairs.filter((p) => p.pairId === active.pair.pairId || p.secret === active.pair.secret).length === 1);
  check(Date.parse(active.pair.expiresAt) > Date.now());
  return active;
}
function sign(secret: string, body: unknown) {
  return createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex');
}
async function claim(
  db: CrmPrisma,
  tenantId: string,
  pairId: string,
  epoch: number,
  actorId: string,
  accountId: string,
  kind: string,
  intentId: string,
  payload: unknown,
  reason?: string,
  remoteId?: string,
) {
  const key = { tenantId, pairId, epoch, kind, intentId };
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  try {
    return await db.deskReceipt.create({
      data: { ...key, actorId, accountId, digest, reason, remoteId, status: 'PENDING' },
    });
  } catch (e) {
    if ((e as { code?: string }).code !== 'P2002') throw e;
    check(kind !== 'NONCE', 409);
    const row = await db.deskReceipt.findFirst({ where: key });
    check(row && row.accountId === accountId && row.actorId === actorId && row.digest === digest, 409);
    return row;
  }
}
export async function receive(db: CrmPrisma, body: unknown, signature: unknown, tenantId: unknown) {
  const parsed = envelope.safeParse(body);
  check(
    parsed.success &&
      typeof tenantId === 'string' &&
      typeof signature === 'string' &&
      /^[a-f0-9]{64}$/.test(signature),
  );
  const { pairId, epoch, accountId, actorId, requestId, issuedAt, operation, payload } = parsed.data;
  const active = connection(tenantId, accountId);
  check(active && active.pair.pairId === pairId && active.pair.epoch === epoch);
  check(timingSafeEqual(Buffer.from(sign(active.pair.secret, body)), Buffer.from(signature)));
  check(
    Math.abs(Date.parse(issuedAt) - Date.now()) <= 90000 &&
      active.link.deskActors.includes(actorId) &&
      active.link.scopes.includes(operation),
  );
  return runInTenantScope({ tenantId }, async () => {
    const account = await db.account.findFirst({
      where: { id: accountId, tenantId, deletedAt: null },
      select: { name: true },
    });
    check(account);
    await claim(db, tenantId, pairId, epoch, actorId, accountId, 'NONCE', requestId, {});
    await db.deskReceipt.deleteMany({
      where: { tenantId, kind: 'NONCE', createdAt: { lt: new Date(Date.now() - 300000) } },
    });
    if (operation === 'account') {
      z.object({}).strict().parse(payload);
      return { accountId, name: account.name };
    }
    const data = referral.parse(payload);
    check(!data.reason.includes('\0'), 422);
    const row = await claim(
      db,
      tenantId,
      pairId,
      epoch,
      actorId,
      accountId,
      'REFERRAL',
      data.intentId,
      data,
      data.reason,
      data.caseId,
    );
    return { accountId, referralId: row.id, status: row.status };
  });
}
export async function dispatch(
  db: CrmPrisma,
  tenantId: string,
  actorId: string,
  accountId: string,
  operation: 'summary' | 'create',
  payload: unknown,
) {
  const active = connection(tenantId, accountId);
  check(active && active.link.crmActors.includes(actorId) && active.link.scopes.includes(operation));
  const { pairId, epoch, deskOrigin, secret, deskTenantId } = active.pair;
  const data = operation === 'create' ? createCase.parse(payload) : pageQuery.parse(payload);
  const receipt =
    'intentId' in data
      ? await claim(db, tenantId, pairId, epoch, actorId, accountId, 'CREATE', data.intentId, data)
      : null;
  const body = {
    pairId,
    epoch,
    actorId,
    requestId: randomUUID(),
    issuedAt: new Date().toISOString(),
    operation,
    accountId,
    payload: data,
  };
  try {
    const response = await fetch(deskOrigin + '/api/v1/crm-bridge/command', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        'x-tenant-id': deskTenantId,
        'x-nexus-signature': sign(secret, body),
      },
    });
    check(response.ok, [403, 409, 422].includes(response.status) ? response.status : 503);
    const result: unknown = await response.json();
    check(connection(tenantId, accountId)?.pair.epoch === epoch);
    if (!receipt)
      return z
        .object({
          accountId: z.literal(accountId),
          cases: z.array(ticket).max(50),
          total: z.number().int().nonnegative(),
        })
        .parse(result);
    const created = z.object({ accountId: z.literal(accountId), case: ticket }).parse(result);
    const saved = await db.deskReceipt.updateMany({
      where: { id: receipt.id, tenantId, OR: [{ remoteId: null }, { remoteId: created.case.id }] },
      data: { status: 'CONFIRMED', remoteId: created.case.id },
    });
    check(saved.count === 1, 409);
    return created;
  } catch (e) {
    throw e instanceof BridgeError ? e : new BridgeError(503);
  }
}
