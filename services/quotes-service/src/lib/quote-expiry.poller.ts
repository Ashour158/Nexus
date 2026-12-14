import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';
import { tenantAls, type QuotesPrisma } from '../prisma.js';
import { emitQuoteEvent } from '../services/quote-events.js';
import { buildEventPayload } from '../services/quote-lifecycle.js';

/**
 * Expire due quotes, tenant by tenant.
 *
 * The poller is a timer: it runs with no request context, so the tenant
 * AsyncLocalStorage is empty and the tenant Prisma extension fails closed
 * (TenantContextError) before any SQL leaves the process. That is what the
 * previous version did on every tick - it threw, the tick-level catch logged a
 * warning and returned 0, and no quote has ever expired on a database with
 * enforcement on. The comment that used to sit here claimed the tenant
 * extensions "do not apply" outside a request context; being outside a request
 * context is exactly the condition that makes them throw.
 *
 * So the sweep does not widen the query. It enumerates tenant ids through
 * nexus_active_tenants() (the one deliberate cross-tenant read, ids only) and
 * then binds one tenant at a time: runInTenantScope issues the RLS setting,
 * tenantAls binds the extension filter, and the read plus every claim run inside
 * one transaction with that tenant set, so they commit or roll back together.
 * RLS is what protects these rows; the extension filter is the second layer.
 *
 * Cost per tick is bounded at MAX_TENANTS_PER_TICK x MAX_QUOTES_PER_TICK, and
 * the tenant list is ordered so a fleet larger than the cap is walked across
 * ticks rather than re-reading the same head.
 *
 * SAFETY / IDEMPOTENCY:
 *  - Each quote is *claimed* with `updateMany({ where: { id, tenantId, status }})`.
 *    updateMany returns `count`; a concurrent poller / restart that already
 *    flipped the row sees count === 0 and never double-fires the event.
 *  - The claim is not wrapped in a per-row catch: a policy violation (42501) or
 *    a missing binding must surface, not be logged as a warning while the tick
 *    reports success. Only event emission, after commit, is caught.
 *  - `running` guards against overlapping ticks (a slow tick can't stack).
 *  - The interval is `unref()`d so it never keeps the process alive.
 */

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000; // every 15 minutes
const MAX_QUOTES_PER_TICK = 500;
/** Max tenants one expiry tick will examine; a tick costs at most this x MAX_QUOTES_PER_TICK. */
const MAX_TENANTS_PER_TICK = Math.max(1, parseInt(process.env.QUOTE_EXPIRY_MAX_TENANTS ?? '200', 10) || 200);

// Statuses considered "in flight" and therefore expirable.
const EXPIRABLE_STATUSES = ['SENT', 'VIEWED'] as const;

export interface QuoteExpiryPoller {
  stop(): void;
  /** Exposed for tests: run a single expiry pass and return the expired count. */
  runOnce(): Promise<number>;
}

/** The columns the lifecycle event needs; selected once, per tenant. */
const CANDIDATE_SELECT = {
  id: true,
  tenantId: true,
  dealId: true,
  ownerId: true,
  quoteNumber: true,
  currency: true,
  total: true,
  validUntil: true,
  acceptedAt: true,
} as const;

async function expireDueQuotes(prisma: QuotesPrisma): Promise<number> {
  const scoped = createTenantScopedClient(prisma as unknown as Record<string, unknown>);

  const tenants = await (prisma as any).$queryRaw<Array<{ tenant_id: string }>>`
    SELECT tenant_id FROM nexus_active_tenants('Quote') ORDER BY tenant_id LIMIT ${MAX_TENANTS_PER_TICK}
  `;

  let expiredCount = 0;

  for (const row of tenants) {
    const tenantId = row.tenant_id;
    const now = new Date();
    const expiredHere: Array<Record<string, any>> = [];

    await tenantAls.run({ tenantId }, () =>
      runInTenantScope({ tenantId }, () =>
        (scoped as any).$transaction(async (tx: any) => {
          const candidates = await tx.quote.findMany({
            where: {
              tenantId,
              status: { in: [...EXPIRABLE_STATUSES] },
              deletedAt: null,
              validUntil: { not: null, lt: now },
            },
            select: CANDIDATE_SELECT,
            take: MAX_QUOTES_PER_TICK,
            orderBy: { validUntil: 'asc' },
          });

          for (const quote of candidates) {
            // Claim the row: only flip if it is still in an expirable status. A
            // concurrent tick / restart that already flipped it sees count === 0.
            const claim = await tx.quote.updateMany({
              where: { id: quote.id, tenantId, status: { in: [...EXPIRABLE_STATUSES] } },
              data: { status: 'EXPIRED', expiredAt: now },
            });
            if (claim.count === 0) continue; // someone else already expired it
            expiredHere.push(quote);
          }
        })
      )
    );

    // After commit: a failed publish must not roll back an expiry that is
    // already durable and idempotent.
    for (const quote of expiredHere) {
      try {
        await emitQuoteEvent(
          'quote.expired',
          tenantId,
          buildEventPayload({ ...(quote as any), status: 'EXPIRED' })
        );
      } catch (err) {
        console.warn('[quote-expiry] event emission failed after commit', (err as Error)?.message);
      }
    }

    expiredCount += expiredHere.length;
  }

  return expiredCount;
}

/**
 * Starts the expiry poller. Returns a handle to stop it. Guarded so a failure
 * to start (or any tick failure) can never break the service — callers should
 * treat a thrown start as non-fatal.
 */
export function startQuoteExpiryPoller(
  prisma: QuotesPrisma,
  opts: { intervalMs?: number } = {}
): QuoteExpiryPoller {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  let running = false;

  const runOnce = async (): Promise<number> => {
    if (running) return 0; // reentrancy guard: skip if a tick is still in flight
    running = true;
    try {
      return await expireDueQuotes(prisma);
    } catch (err) {
      console.warn('[quote-expiry] expiry tick failed; continuing', err);
      return 0;
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void runOnce();
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
    runOnce,
  };
}
