import { runWithTenant } from '@nexus/service-utils/request-context';
import type { NexusKafkaEvent } from '@nexus/shared-types';

type Handler = (event: NexusKafkaEvent) => Promise<unknown>;

/**
 * Bind the event's tenant around a consumer handler.
 *
 * The roll-up writes ForecastAggregate and ForecastSnapshot rows through the
 * tenant-scoped client, which refuses with no tenant in scope. The tenant comes
 * from the envelope - the field the relay writes from the outbox column - and an
 * event without one is refused rather than handled unscoped: a roll-up that
 * cannot name its tenant cannot know which tenant's forecast it is rewriting.
 */
export function tenantBound<H extends Handler>(handler: H): H {
  return ((event: NexusKafkaEvent) => {
    const tenantId = (event as { tenantId?: unknown } | null | undefined)?.tenantId;
    if (typeof tenantId !== 'string' || tenantId.length === 0) {
      throw new Error(`${String((event as { type?: string })?.type)} arrived with no tenantId on the envelope; refusing to roll up unscoped`);
    }
    return runWithTenant(tenantId, () => handler(event));
  }) as H;
}
