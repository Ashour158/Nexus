import type { NexusKafkaEvent } from '@nexus/shared-types';
import { NotFoundError, ValidationError } from '@nexus/service-utils';
import type { PrismaClient, Prisma } from '../../../../node_modules/.prisma/integration-client/index.js';
import type { IntegrationPrisma } from '../prisma.js';
import type { createFieldCrypto } from '../lib/crypto.js';
import { signWebhookBody } from '../lib/crypto.js';
import { createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import type {
  CreateWebhookSubscriptionInput,
  UpdateWebhookSubscriptionInput,
} from '@nexus/validation';
import { alsStore } from '../request-context.js';

type Crypto = ReturnType<typeof createFieldCrypto>;

const PRIVATE_IP_RE = [
  /^10\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^127\./,
  /^169\.254\./,
  /^::1$/,
  /^fc[0-9a-f]{2}:/i,
  /^fd[0-9a-f]{2}:/i,
];

async function isSsrfSafe(url: string): Promise<boolean> {
  try {
    const { hostname } = new URL(url);
    const { address } = await lookup(hostname);
    return !PRIVATE_IP_RE.some((re) => re.test(address));
  } catch {
    return false;
  }
}

type DeliveryWithSub = Awaited<
  ReturnType<
    PrismaClient['webhookDelivery']['findMany']
  >
>[number] & {
  idempotencyKey?: string;
  subscription: {
    targetUrl: string;
    secret: string;
    isActive: boolean;
  };
};

/** Stable fallback identity for an event that carries no id. */
function hashPayload(event: unknown): string {
  return createHash('sha256').update(JSON.stringify(event)).digest('hex').slice(0, 32);
}

export interface WebhookServiceOptions {
  /** Clock, injectable so retry and lease timing is testable. */
  now?: () => Date;
  /** Jitter source, injectable for deterministic tests. */
  random?: () => number;
  /** Identifies this worker in the delivery lease. */
  workerId?: string;
}

/** Retry budget per delivery before it is parked as DEAD. */
export const WEBHOOK_MAX_ATTEMPTS = 5;
/** How long a worker owns a delivery before another worker may take it back. */
export const WEBHOOK_CLAIM_LEASE_MS = 60_000;

export function createWebhooksService(deps: {
  prisma: IntegrationPrisma;
  raw: PrismaClient;
  crypto: Crypto;
} & WebhookServiceOptions) {
  const { prisma, raw, crypto } = deps;
  const clock = deps.now ?? (() => new Date());
  const random = deps.random ?? Math.random;
  const workerId = deps.workerId ?? 'worker-' + randomBytes(16).toString('hex');

  function newSigningSecret(): string {
    return randomBytes(32).toString('hex');
  }

  /** Enforce https-only subscriber URLs at write time (defence-in-depth on top
   * of the delivery-time SSRF/private-IP block). Throws ValidationError. */
  function assertHttpsUrl(targetUrl: string): void {
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      throw new ValidationError('targetUrl must be a valid URL');
    }
    if (parsed.protocol !== 'https:') {
      throw new ValidationError('targetUrl must use https');
    }
  }

  /**
   * Retry only what can succeed later.
   *
   * A 4xx (except 408/429) means the subscriber rejected the payload itself —
   * retrying it five times changes nothing and delays everything behind it, so
   * those go straight to FAILED. 5xx, 429, 408 and network failures are retried
   * with exponential backoff and jitter.
   */
  function isRetryableStatus(httpStatus: number): boolean {
    if (httpStatus === 0) return true;
    if (httpStatus === 408 || httpStatus === 429) return true;
    return httpStatus >= 500;
  }

  function backoffMs(attempt: number): number {
    const base = Math.min(60_000, 1000 * 2 ** Math.max(0, attempt - 1));
    return base + Math.floor(random() * 250);
  }

  /**
   * Clears the delivery lease; every terminal or retry write goes through it.
   *
   * The scoped client, because this is a write on a tenant's row and no write happens
   * outside that tenant's scope. It used to be the raw client, and under the policies
   * that UPDATE matched no row: the drain claimed and sent a delivery and then could
   * never mark it SENT, so every webhook was re-sent or left leased. Found by
   * src/__tests__/tenant-isolation.test.ts against a real database with policies.
   */
  async function finishDelivery(id: string, data: Record<string, unknown>): Promise<void> {
    await prisma.webhookDelivery.update({
      where: { id, lockedBy:workerId },
      data: { ...data, lockedAt: null, lockedUntil: null, lockedBy: null },
    });
  }

  async function scheduleRetry(
    id: string,
    attempt: number,
    httpStatus: number,
    responseBody: string
  ): Promise<void> {
    if (attempt >= WEBHOOK_MAX_ATTEMPTS || !isRetryableStatus(httpStatus)) {
      await finishDelivery(id, {
        // Retry budget exhausted, or a permanent rejection — terminal.
        status: 'DEAD',
        httpStatus: httpStatus || null,
        responseBody: responseBody.slice(0, 8000),
        attemptCount: attempt,
        nextRetryAt: null,
      });
      return;
    }
    await finishDelivery(id, {
      status: 'RETRYING',
      httpStatus: httpStatus || null,
      responseBody: responseBody.slice(0, 8000),
      attemptCount: attempt,
      nextRetryAt: new Date(clock().getTime() + backoffMs(attempt)),
    });
  }

  async function deliverOne(row: DeliveryWithSub): Promise<void> {
    if (!row.subscription?.isActive) {
      await finishDelivery(row.id, { status: 'FAILED', responseBody: 'subscription_inactive' });
      return;
    }

    let plainSecret: string;
    try {
      plainSecret = crypto.decrypt(row.subscription.secret);
    } catch {
      await finishDelivery(row.id, { status: 'FAILED', responseBody: 'decrypt_failed' });
      return;
    }

    if (!(await isSsrfSafe(row.subscription.targetUrl))) {
      await finishDelivery(row.id, { status: 'FAILED', responseBody: 'ssrf_blocked_private_ip' });
      return;
    }

    const body = JSON.stringify({
      id: row.id,
      type: row.eventType,
      payload: row.payload,
      idempotencyKey: row.idempotencyKey ?? row.id,
    });
    const sig = signWebhookBody(plainSecret, body);
    const attempt = row.attemptCount;

    try {
      const res = await fetch(row.subscription.targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Nexus-Event': row.eventType,
          'X-Nexus-Delivery': row.id,
          'X-Nexus-Idempotency-Key': row.idempotencyKey ?? row.id,
          'X-Nexus-Attempt': String(attempt),
          'X-Nexus-Signature': `sha256=${sig}`,
        },
        body, redirect:'error',
        signal: AbortSignal.timeout(15_000),
      });
      const text = await res.text().catch(() => '');
      if (res.ok) {
        await finishDelivery(row.id, {
          status: 'DELIVERED',
          httpStatus: res.status,
          responseBody: text.slice(0, 8000),
          deliveredAt: clock(),
          attemptCount: attempt,
          nextRetryAt: null,
        });
        return;
      }
      await scheduleRetry(row.id, attempt, res.status, text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'fetch_error';
      await scheduleRetry(row.id, attempt, 0, msg);
    }
  }

  /**
   * Take ownership of one delivery.
   *
   * The claim is a single conditional UPDATE: it succeeds only for a row that is
   * still PENDING/RETRYING and is not leased by another worker. That is what
   * stops two replicas from delivering the same event twice, and what makes a
   * crashed worker's rows recoverable — its lease expires and the next pass
   * claims them again, so an event is never dropped because a pod died mid-send.
   */
  async function claimDelivery(id: string): Promise<DeliveryWithSub | null> {
    const now = clock();
    // The scoped delegate, always: the claim runs inside the row's tenant scope, which
    // is where the caller already is. There is no per-statement client choice left to
    // get wrong, and on the raw client this UPDATE would match no row under the
    // policies and return count 0 without erroring.
    const claimed = await prisma.webhookDelivery.updateMany({
      where: {
        id,
        status: { in: ['PENDING', 'RETRYING'] },
        AND: [
          { OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }] },
          { OR: [{ status: 'PENDING' }, { nextRetryAt: null }, { nextRetryAt: { lte: now } }] },
        ],
      },
      data: {
        lockedAt: now,
        lockedUntil: new Date(now.getTime() + WEBHOOK_CLAIM_LEASE_MS),
        lockedBy: workerId,
        attemptCount: { increment: 1 },
      },
    });
    if (!claimed || claimed.count !== 1) return null;
    const row = await prisma.webhookDelivery.findUnique({
      where: { id },
      include: { subscription: true },
    });
    return (row as unknown as DeliveryWithSub) ?? null;
  }

  return {
    async listSubscriptions(page?: { afterId?: string; limit: number }) {
      const rows = await prisma.webhookSubscription.findMany({
        take: page?.limit ?? 500,
        orderBy: page ? { id: 'asc' } : { createdAt: 'desc' },
        where: page?.afterId ? { id: { gt: page.afterId } } : {},
      });
      return rows.map(({ secret: _s, ...r }) => r);
    },

    async createSubscription(input: CreateWebhookSubscriptionInput) {
      assertHttpsUrl(input.targetUrl);
      const plain = newSigningSecret();
      const enc = crypto.encrypt(plain);
      const tid = alsStore.get('tenantId') as string;
      const row = await prisma.webhookSubscription.create({
        data: {
          tenantId: tid,
          name: input.name,
          targetUrl: input.targetUrl,
          events: input.events,
          secret: enc,
        },
      });
      const { secret: _s, ...rest } = row;
      return { subscription: rest, signingSecret: plain };
    },

    async updateSubscription(id: string, input: UpdateWebhookSubscriptionInput) {
      if (input.targetUrl !== undefined) assertHttpsUrl(input.targetUrl);
      const cur = await prisma.webhookSubscription.findFirst({ where: { id } });
      if (!cur) throw new NotFoundError('WebhookSubscription', id);
      const row = await prisma.webhookSubscription.update({
        where: { id },
        data: {
          ...input,
          version: { increment: 1 },
        },
      });
      const { secret: _s, ...rest } = row;
      return rest;
    },

    async deleteSubscription(id: string) {
      await prisma.webhookSubscription.delete({ where: { id } });
    },

    async enqueueFromDomainEvent(event: NexusKafkaEvent): Promise<void> {
      const eventType = event.type;
      // The consumer has already bound the verified envelope tenant. Only
      // the scoped client propagates that binding into Postgres RLS.
      const subs = await prisma.webhookSubscription.findMany({
        where: {
          tenantId: event.tenantId,
          isActive: true,
          events: { has: eventType },
        },
      });
      if (subs.length === 0) return;
      const payload = { ...event };
      // Kafka delivers at least once, so the same event can arrive twice. The
      // idempotency key is derived from the event id, not random, and the unique
      // index on (subscriptionId, idempotencyKey) makes the second insert a no-op
      // instead of a second POST to the customer's endpoint.
      const eventId = String((event as { eventId?: string }).eventId ?? '') || hashPayload(event);
      await prisma.webhookDelivery.createMany({
        data: subs.map((s) => ({
          subscriptionId: s.id,
          tenantId: event.tenantId,
          eventType,
          payload: payload as object,
          status: 'PENDING' as const,
          idempotencyKey: s.id + ':' + eventId,
        })),
        skipDuplicates: true,
      });
    },

    /** Paginated delivery log for a subscription, newest first. Tenant-scoped; never leaks the secret. */
    async listDeliveries(subscriptionId: string, opts: { page: number; limit: number }) {
      // Confirm the subscription exists within the caller's tenant (prisma is tenant-scoped).
      const sub = await prisma.webhookSubscription.findFirst({
        where: { id: subscriptionId },
        select: { id: true },
      });
      if (!sub) throw new NotFoundError('WebhookSubscription', subscriptionId);

      const skip = (opts.page - 1) * opts.limit;
      const [rows, total] = await Promise.all([
        prisma.webhookDelivery.findMany({
          where: { subscriptionId },
          orderBy: { createdAt: 'desc' },
          skip,
          take: opts.limit,
          select: {
            id: true,
            eventType: true,
            status: true,
            httpStatus: true,
            attemptCount: true,
            nextRetryAt: true,
            deliveredAt: true,
            createdAt: true,
          },
        }),
        prisma.webhookDelivery.count({ where: { subscriptionId } }),
      ]);
      return { data: rows, page: opts.page, limit: opts.limit, total };
    },

    /** Single delivery detail (may include responseBody). Tenant-scoped. Returns null if not found. */
    async getDelivery(deliveryId: string) {
      const row = await prisma.webhookDelivery.findFirst({
        where: { id: deliveryId },
        select: {
          id: true,
          subscriptionId: true,
          eventType: true,
          payload: true,
          status: true,
          httpStatus: true,
          responseBody: true,
          attemptCount: true,
          nextRetryAt: true,
          deliveredAt: true,
          createdAt: true,
        },
      });
      return row;
    },

    /** Rotate a subscription's signing secret. Returns the new plaintext secret ONCE. Tenant-scoped. */
    async rotateSecret(subscriptionId: string) {
      const cur = await prisma.webhookSubscription.findFirst({ where: { id: subscriptionId } });
      if (!cur) throw new NotFoundError('WebhookSubscription', subscriptionId);
      const plain = newSigningSecret();
      await prisma.webhookSubscription.update({
        where: { id: subscriptionId },
        data: { secret: crypto.encrypt(plain), version: { increment: 1 } },
      });
      return { id: subscriptionId, signingSecret: plain };
    },

    async replayDelivery(deliveryId: string, subscriptionId?: string): Promise<boolean> {
      const where: Prisma.WebhookDeliveryWhereInput = { id: deliveryId, ...(subscriptionId ? {subscriptionId} : {}), status: { in: ['DEAD','FAILED'] } };
      const row = await prisma.webhookDelivery.findFirst({
        where,
        include: { subscription: true },
      });
      if (!row || !row.subscription?.isActive) return false;
      const reset = await prisma.webhookDelivery.updateMany({
        where: { ...where, tenantId: row.tenantId, subscriptionId: row.subscriptionId },
        data: {
          status: 'PENDING',
          attemptCount: 0,
          nextRetryAt: null,
          responseBody: null,
          httpStatus: null,
          lockedAt: null,
          lockedUntil: null,
          lockedBy: null,
        },
      });
      return reset.count === 1;
    },

    /**
     * Tenant ids with queued deliveries, for the poller's per-tenant pass.
     *
     * Reads `nexus_active_tenants('WebhookDelivery')` through the raw client: it is a
     * SECURITY DEFINER function returning ids only, and it is the one deliberate
     * cross-tenant read in the drain path. A drain with no tenant bound matches no
     * rows under RLS and reports zero without raising, which is what the old
     * cross-tenant wrapper hid.
     */
    async activeTenantIds(): Promise<string[]> {
      const rows = await raw.$queryRaw<Array<{ tenant_id: string }>>`
        SELECT tenant_id FROM nexus_active_tenants('WebhookDelivery')
      `;
      return rows.map((row) => row.tenant_id);
    },

    async processDeliveryQueue(batch = 25, tenantId?: string): Promise<number> {
      const now = clock();
      // One client, one scope. The poller walks the tenants `activeTenants` reports and
      // calls this inside each tenant's `runInTenantScope`, so every statement here -
      // the queue read, the claim, the send's writes - runs as that tenant. The raw
      // client is for tenant discovery and the health probe and nothing else; an
      // unbound call has no tenant whose work it could do, so it does none.
      if (!tenantId) return 0;
      const candidates = await prisma.webhookDelivery.findMany({
        where: {
          // Explicit: a delivery pass that finds nothing must be a bug, not the RLS
          // policy quietly matching zero rows.
          tenantId,
          status: { in: ['PENDING', 'RETRYING'] },
          AND: [
            { OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }] },
            { OR: [{ status: 'PENDING' }, { nextRetryAt: null }, { nextRetryAt: { lte: now } }] },
          ],
        },
        take: batch,
        distinct: ['subscriptionId'],
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, subscriptionId: true },
      });

      // Bounded concurrency: claim one row at a time, then deliver. A row that
      // another worker already claimed is skipped, not retried here.
      const CONCURRENCY = 10;
      let done = 0;
      for (let i = 0; i < candidates.length; i += CONCURRENCY) {
        const chunk = candidates.slice(i, i + CONCURRENCY);
        const results = await Promise.allSettled(
          chunk.map(async (candidate) => {
            // A retry waiting for its deadline or an active lease still heads
            // its subscription. Other subscriptions drain independently.
            const first = await prisma.webhookDelivery.findFirst({
              where:{ tenantId, subscriptionId:candidate.subscriptionId, status:{ in:['PENDING','RETRYING'] } },
              orderBy:[{createdAt:'asc'},{id:'asc'}], select:{id:true},
            });
            if (first?.id !== candidate.id) return 0;
            const claimed = await claimDelivery(candidate.id);
            if (!claimed) return 0;
            await deliverOne(claimed);
            return 1;
          })
        );
        for (const result of results) {
          if (result.status === 'fulfilled') done += result.value;
        }
      }
      return done;
    },
  };
}
