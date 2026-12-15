import type { NexusConsumer } from '@nexus/kafka';
import { runInTenantScope } from '@nexus/service-utils';

/**
 * Subscribe a handler that runs inside the event's tenant.
 *
 * Every consumer in this service queries through the tenant-scoped client, which refuses a query
 * with no tenant bound (packages/service-utils/src/tenant-scope.ts): a query that silently runs
 * unscoped is how one tenant's rows reach another tenant's handler. The binding therefore has to
 * happen once per event, before the handler body runs, from the envelope's `tenantId`.
 *
 * An event that carries no tenantId runs nothing. Skipping is deliberate rather than lazy: the
 * alternative is a handler querying with nothing bound, and under the launch posture that query
 * returns nothing anyway, so the observable outcome is the same while the unscoped access is not.
 *
 * `consumer.on(topic, handler)` becomes `onWithTenant(consumer, topic, handler)` - same argument
 * order with the consumer first - so no handler body had to change.
 */
export function onWithTenant(
  consumer: NexusConsumer,
  topic: string,
  handler: (event: any) => Promise<void>,
): void {
  consumer.on(topic, async (event: any) => {
    const tenantId = typeof event?.tenantId === 'string' && event.tenantId.length > 0 ? event.tenantId : undefined;
    if (!tenantId) return;
    await runInTenantScope({ tenantId }, () => handler(event));
  });
}
