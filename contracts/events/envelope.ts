import { z } from 'zod';
import { NexusEventType } from '../../packages/shared-types/src/event-registry.generated.js';

const id = z.string().trim().min(1);
export { NexusEventType };
export const NexusEventEnvelope = z.object({
  eventId: z.string().regex(/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i),
  eventType: NexusEventType,
  schemaVersion: z.literal(1),
  occurredAt: z.string().datetime(),
  tenantId: id,
  legalEntityId: id.optional(),
  producer: z.enum(['identity', 'platform', 'customer', 'revenue', 'automation', 'engagement',
    'service', 'content', 'intelligence', 'agents']),
  aggregateType: id,
  aggregateId: id,
  actorId: id,
  actorType: z.enum(['USER', 'API_KEY', 'SYSTEM_WORKER', 'AGENT', 'PUBLIC_TOKEN']),
  correlationId: id,
  causationId: id.optional(),
  payload: z.record(z.string(), z.unknown()),
}).strict().refine((event) => event.eventType.startsWith(event.producer + '.'), {
  message: 'Event context must match producer',
});
export type NexusEventEnvelope = z.infer<typeof NexusEventEnvelope>;
