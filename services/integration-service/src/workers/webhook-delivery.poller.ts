import { runInTenantScope } from '@nexus/service-utils';
import type { createWebhooksService } from '../services/webhooks.service.js';

type Webhooks = ReturnType<typeof createWebhooksService>;

/**
 * DB-backed outbound webhook delivery poller (additive, FAIL-OPEN).
 *
 * `enqueueFromDomainEvent` inserts PENDING `WebhookDelivery` rows when a
 * subscribed domain event arrives, but nothing drives their delivery. This
 * poller periodically calls {@link Webhooks.processDeliveryQueue}, which:
 *   - picks up PENDING deliveries and RETRYING ones whose `nextRetryAt` is due,
 *   - POSTs the signed payload (HMAC-SHA256 in `X-Nexus-Signature`) to the
 *     subscriber URL, isolated per-delivery,
 *   - logs the attempt (status, http status, response, attemptCount), and
 *   - schedules an exponential-backoff retry or marks FAILED past the cap.
 *
 * SAFETY:
 *  - Reentrancy guard: overlapping ticks are skipped, so a slow batch never
 *    stacks up concurrent delivery passes.
 *  - The whole tick is wrapped in try/catch; a failing tick logs and returns.
 *  - The interval is `unref()`d so it never keeps the process alive on shutdown.
 *  - Interval is env-configurable via WEBHOOK_DELIVERY_INTERVAL_MS.
 */

const DEFAULT_INTERVAL_MS = 5_000;

export interface WebhookDeliveryPoller {
  stop(): void;
  /** One tenant's delivery pass, returning rows processed. */
  runOnce(tenantId: string): Promise<number>;
  /** One pass over every tenant with queued deliveries. */
  sweep(): Promise<number>;
}

export function startWebhookDeliveryPoller(
  webhooks: Webhooks,
  opts: { intervalMs?: number; batchSize?: number } = {}
): WebhookDeliveryPoller {
  const intervalMs =
    opts.intervalMs ?? Number(process.env.WEBHOOK_DELIVERY_INTERVAL_MS ?? DEFAULT_INTERVAL_MS);
  const batchSize = opts.batchSize ?? Number(process.env.WEBHOOK_DELIVERY_BATCH ?? 25);

  let running = false;

  const deliver = async (tenantId: string): Promise<number> => {
    try {
      return await webhooks.processDeliveryQueue(batchSize, tenantId);
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[webhook-delivery] Tenant delivery failed. Retrying on the next pass.');
      return 0;
    }
  };

  /**
   * One pass, tenant by tenant. The old `runCrossTenant` wrapper silenced the wrapper
   * and not the database: unbound, `nexus_current_tenant()` is NULL, the
   * `tenant_isolation` policy on WebhookDelivery matches nothing, and the drain
   * reported zero deliveries without raising. The ids come from
   * `nexus_active_tenants('WebhookDelivery')`; each tenant's drain runs bound.
   */
  // Reserve the entire pass before discovery, including gaps between tenants.
  const exclusive = async (work: () => Promise<number>): Promise<number> => {
    if (running) return 0;
    running = true;
    try {
      return await work();
    } finally {
      running = false;
    }
  };
  const runOnce = (tenantId: string) => exclusive(() => deliver(tenantId));
  const sweep = () => exclusive(async () => {
    const tenants = await webhooks.activeTenantIds();
    let delivered = 0;
    for (const tenantId of tenants) {
      delivered += await runInTenantScope({ tenantId }, () => deliver(tenantId));
    }
    return delivered;
  });

  const timer = setInterval(() => {
    void sweep().catch(() => {
      // Never log query text, webhook URLs or payloads from the original error.
      // eslint-disable-next-line no-console
      console.warn('[webhook-delivery] Sweep failed. Retrying on the next pass.');
    });
  }, intervalMs);
  // Do not keep the event loop alive.
  if (typeof timer.unref === 'function') timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
    runOnce,
    sweep,
  };
}
