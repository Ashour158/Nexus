import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { currentDeskSeats, checkCommercialAccess, NexusError, runInTenantScope } from '@nexus/service-utils';
import type { CrmPrisma } from '../prisma.js';

export const deskIdentifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const id = deskIdentifier;
const identity = { contactId: id.optional() };
const uuid = z.string().uuid();
const grants = z.array(
  z.object({
    rosterDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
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
        requesters: z
          .array(z.object({ contactId: id, confirmed: z.literal(true) }).strict())
          .min(1)
          .max(100)
          .optional(),
        confirmed: z.literal(true),
        crmActors: z.array(id),
        deskActors: z.array(id),
        scopes: z.array(
          z.enum([
            'account',
            'referral',
            'service-case',
            'summary',
            'create',
            'conversation',
            'reply',
            'attachment',
            'referrals',
          ]),
        ),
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
    operation: z.enum(['account', 'referral', 'referrals']),
    payload: z.unknown(),
  })
  .strict();
const referral = z
  .object({ ...identity, intentId: uuid, caseId: id, reviewMessageId: id.optional(), requestedAt: z.string().datetime().optional(), reason: z.string().trim().min(1).max(500) })
  .strict();
export const createCase = z
  .object({
    ...identity,
    intentId: uuid,
    subject: z.string().trim().min(3).max(150),
    description: z.string().trim().min(1).max(3000),
    priority: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  })
  .strict();
export const pageQuery = z
  .object({
    ...identity,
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
    const messages: Record<number, string> = {
      403: 'You no longer have access to this Desk record.',
      404: 'The requested Desk record could not be found.',
      409: 'This Desk request conflicts with an earlier action. Refresh before retrying.',
      422: 'Desk could not accept these details. Check the request and try again.',
    };
    super('DESK_BRIDGE', messages[statusCode] ?? 'Desk connection unavailable', statusCode);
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
  check(Date.parse(active.pair.expiresAt) > Date.now(), 503);
  for (const r of active.link.requesters ?? []) {
    check(
      pairs
        .filter((p) => p.crmTenantId === tenantId)
        .flatMap((p) => p.links)
        .flatMap((l) => l.requesters ?? [])
        .filter((other) => other.contactId === r.contactId).length === 1,
    );
  }
  let deadlines = 0;
  const seats = currentDeskSeats(active.pair, active.link, date => {
    deadlines += 1;
    if (Date.parse(date) < Date.parse(active.pair.expiresAt)) active.pair.expiresAt = new Date(date).toISOString();
  });
  check(seats && (!process.env.NEXUS_DESK_ROSTER_PATH || deadlines === 2), 503);
  active.link.crmActors = seats.crmActors;
  active.link.deskActors = seats.deskActors ?? [];
  return active;
}
type Active = NonNullable<ReturnType<typeof connection>>;
export async function ensureLinked(db: CrmPrisma, active: Active) {
  const { crmTenantId: tenantId, pairId, epoch } = active.pair;
  const revoked = await db.deskReceipt.findFirst({
    where: { tenantId, pairId, epoch: { gte: epoch }, kind: 'UNLINK', accountId: active.link.accountId },
  });
  check(!revoked);
}
async function verifyContact(db: CrmPrisma, active: Active, contactId?: string) {
  if (!active.link.requesters) {
    check(contactId === undefined);
    return;
  }
  check(contactId && active.link.requesters.some((r) => r.contactId === contactId));
  check(
    await db.contact.findFirst({
      where: {
        id: contactId,
        tenantId: active.pair.crmTenantId,
        accountId: active.link.accountId,
        isActive: true,
        deletedAt: null,
      },
      select: { id: true },
    }),
  );
}
const fileType = z.enum(['application/pdf', 'image/png', 'image/jpeg']);
const filename = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\\/\x00-\x1f\x7f]+$/);
const file = z.object({ id, filename, mimeType: fileType, sizeBytes: z.number().int().min(1).max(2097152) });
const message = z.object({
  id,
  author: z.enum(['AGENT', 'CUSTOMER']),
  body: z.string().max(65536),
  createdAt: z.string().datetime(),
  attachments: z.array(file).max(32).optional(),
});
const requests = {
  create: createCase,
  'renewal-evidence': z.object({ ...identity, caseId: id }).strict(),
  'service-case': z.object({ ...identity, caseId: id }).strict(),
  summary: pageQuery,
  receipt: z.object({ ...identity, intentId: uuid }).strict(),
  conversation: pageQuery.extend({ caseId: id }),
  reply: z
    .object({
      ...identity,
      caseId: id,
      intentId: uuid,
      body: z
        .string()
        .trim()
        .min(1)
        .max(3000)
        .refine((s) => !s.includes('\0')),
    })
    .strict(),
  attachment: z.object({ ...identity, caseId: id, messageId: id, attachmentId: id }).strict(),
};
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
      data: {
        ...key,
        contactId: z.object(identity).parse(payload).contactId,
        actorId,
        accountId,
        digest,
        reason,
        remoteId,
        status: 'PENDING',
      },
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
    await checkCommercialAccess(tenantId, 'crm-service', '/api/v1/desk-bridge/command');
    const account = await db.account.findFirst({
      where: { id: accountId, tenantId, deletedAt: null },
      select: { name: true },
    });
    check(account);
    await ensureLinked(db, active);
    const { contactId } = z.object(identity).parse(payload);
    await verifyContact(db, active, contactId);
    await claim(db, tenantId, pairId, epoch, actorId, accountId, 'NONCE', requestId, {});
    await db.deskReceipt.deleteMany({
      where: { tenantId, kind: 'NONCE', createdAt: { lt: new Date(Date.now() - 300000) } },
    });
    if (operation === 'account') {
      z.object(identity).strict().parse(payload);
      return { contactId, accountId, name: account.name };
    }
    if (operation === 'referrals') {
      const { caseId } = z
        .object({ ...identity, caseId: id })
        .strict()
        .parse(payload);
      const rows = await db.deskReceipt.findMany({
        where: {
          tenantId,
          pairId,
          epoch,
          kind: 'REFERRAL',
          actorId,
          contactId: contactId ?? null,
          accountId,
          remoteId: caseId,
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: { id: true, status: true },
      });
      return {
        accountId,
        contactId,
        caseId,
        referrals: rows.map((row) => ({ referralId: row.id, status: row.status })),
      };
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
    return { contactId, accountId, referralId: row.id, status: row.status };
  });
}
// Older peers remain readable during a rolling update, but the deployment
// gate separately requires proof of the Desk horizon before declaring readiness.
export function summaryExpiry(local: string, result: unknown) {
  const peer = z.object({deskExpiresAt: z.string().datetime().optional()}).safeParse(result);
  check(peer.success, 503);
  const earliest = Math.min(Date.parse(local), peer.data.deskExpiresAt ? Date.parse(peer.data.deskExpiresAt) : Infinity);
  check(earliest > Date.now(), 503);
  return new Date(earliest).toISOString();
}

export async function dispatch(
  db: CrmPrisma,
  tenantId: string,
  actorId: string,
  accountId: string,
  operation: keyof typeof requests,
  payload: unknown,
) {
  const active = connection(tenantId, accountId);
  check(
    active &&
      active.link.crmActors.includes(actorId) &&
      active.link.scopes.includes(operation === 'receipt' ? 'create' : operation === 'renewal-evidence' ? 'referral' : operation),
  );
  await ensureLinked(db, active);
  const { pairId, epoch, deskOrigin, secret, deskTenantId } = active.pair;
  const data = requests[operation].parse(payload);
  await verifyContact(db, active, data.contactId);
  let receipt;
  if ('intentId' in data) {
    if (operation === 'receipt') {
      receipt = await db.deskReceipt.findFirst({
        where: {
          tenantId,
          pairId,
          epoch,
          actorId,
          accountId,
          kind: 'CREATE',
          contactId: data.contactId ?? null,
          intentId: data.intentId,
        },
      });
      check(receipt, 403);
    } else
      receipt = await claim(
        db,
        tenantId,
        pairId,
        epoch,
        actorId,
        accountId,
        operation === 'reply' ? 'REPLY' : 'CREATE',
        data.intentId,
        data,
      );
  }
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
    check(response.ok, [403, 404, 409, 422].includes(response.status) ? response.status : 503);
    // Bound untrusted peer responses even if content-length is absent or compressed.
    const reader = response.body?.getReader();
    check(reader, 503);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const maxBytes = operation === 'attachment' ? 2900000 : 4194304;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new BridgeError(503);
      }
      chunks.push(value);
    }
    const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const current = connection(tenantId, accountId);
    check(
      current &&
        current.pair.epoch === epoch &&
        current.pair.pairId === pairId &&
        current.pair.deskTenantId === deskTenantId &&
        current.pair.deskOrigin === deskOrigin &&
        current.pair.secret === secret &&
        current.link.crmActors.includes(actorId) &&
        current.link.scopes.includes(operation === 'receipt' ? 'create' : operation === 'renewal-evidence' ? 'referral' : operation),
    );
    await ensureLinked(db, current);
    await verifyContact(db, current, data.contactId);
    check(z.object(identity).parse(result).contactId === data.contactId, 503);
    if ('caseId' in data) {
      const bound = z.object({ accountId: z.literal(accountId), caseId: z.literal(data.caseId) });
      if (operation === 'renewal-evidence') {
        return bound.extend({
          intentId: uuid, reviewMessageId: id, requestedAt: z.string().datetime(),
          caseNumber: z.string().min(1).max(80), buyer: z.string().max(120).nullable(),
          excerpt: z.string().min(1).max(64),
        }).parse(result);
      }
      if (operation === 'service-case') {
        const source = bound
          .extend({
            ...identity,
            number: z.union([z.number().int(), z.string().min(1).max(80)]),
            status: id,
            updatedAt: z.string().datetime(),
            resolvedAt: z.string().datetime().nullable(),
            coverage: z.object({
              state: z.enum(['NONE', 'PENDING', 'APPROVED', 'REJECTED', 'REVOKED']),
              revision: z.string().regex(/^[a-f0-9]{64}$/),
            }).strict().optional(),
          })
          .parse(result);
        return { ...source, deskTenantId, pairId, epoch };
      }
      if (operation === 'attachment') {
        const fileParams = requests.attachment.parse(data);
        const download = bound
          .extend({
            messageId: z.literal(fileParams.messageId),
            attachmentId: z.literal(fileParams.attachmentId),
            filename,
            mimeType: fileType,
            contentBase64: z.string().min(4).max(2796204),
          })
          .parse(result);
        const bytes = Buffer.from(download.contentBase64, 'base64');
        check(bytes.length <= 2097152 && bytes.toString('base64') === download.contentBase64, 503);
        return download;
      }
      if ('body' in data) {
        const sent = bound
          .extend({ message: message.extend({ author: z.literal('AGENT') }).omit({ attachments: true }) })
          .parse(result);
        check(receipt);
        const saved = await db.deskReceipt.updateMany({
          where: { id: receipt.id, tenantId, OR: [{ remoteId: null }, { remoteId: sent.message.id }] },
          data: { status: 'CONFIRMED', remoteId: sent.message.id },
        });
        check(saved.count === 1, 409);
        return sent;
      }
      const messages = current.link.scopes.includes('attachment')
        ? message
        : message.omit({ attachments: true });
      return bound
        .extend({
          messages: z.array(messages).max(requests.conversation.parse(data).limit),
          total: z.number().int().nonnegative(),
        })
        .parse(result);
    }
    if (!receipt)
      return z
        .object({
          accountId: z.literal(accountId),
          cases: z.array(ticket).max(50),
          deskExpiresAt: z.string().datetime().optional(),
          total: z.number().int().nonnegative(),
          priorities: z.array(z.object({ priority: id, count: z.number().int().positive() })).max(32).optional(),
        })
        .refine(({ priorities, total, cases }) => total >= cases.length && (!priorities ||
          (new Set(priorities.map(item => item.priority)).size === priorities.length &&
            priorities.reduce((sum, item) => sum + item.count, 0) === total)))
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
