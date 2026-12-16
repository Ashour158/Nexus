import { runWithTenant } from '@nexus/service-utils/request-context';
import type { NexusKafkaEvent } from '@nexus/shared-types';

type Handler = (event: NexusKafkaEvent) => Promise<unknown>;

/**
 * Bind the event's tenant around a consumer handler.
 *
 * NexusConsumer does this for every handler it registers (packages/kafka), but a
 * file-level binding is what the tenant-binding gate reads, and it is also the
 * thing that keeps working if a handler is ever registered another way. The
 * tenant comes from the envelope, which is what the relay writes from the outbox
 * column; a handler that trusted a payload field could be pointed at another
 * tenant by whatever published the event.
 *
 * With no tenant on the envelope this throws rather than running unscoped: a
 * handler in this service holds third-party OAuth tokens and webhook signing
 * secrets, so an unscoped read is a credential disclosure, not a display bug.
 */
export function tenantBound<H extends Handler>(handler: H): H {
  return ((event: NexusKafkaEvent) => {
    const tenantId = (event as { tenantId?: unknown } | null | undefined)?.tenantId;
    if (typeof tenantId !== 'string' || tenantId.length === 0) {
      throw new Error(`${String((event as { type?: string })?.type)} arrived with no tenantId on the envelope; refusing to handle it unscoped`);
    }
    return runWithTenant(tenantId, () => handler(event));
  }) as H;
}
