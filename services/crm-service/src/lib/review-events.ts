import { AsyncLocalStorage } from 'node:async_hooks';
import { getCausation, type NexusProducer } from '@nexus/kafka';
import type { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';

// During an approved edit the owning service supplies the canonical domain
// events. Suppress only the duplicate generic update for that exact record.
export const reviewedEdit = new AsyncLocalStorage<{ tenantId: string; module: string; recordId: string }>();

export function reviewEvents(reviewId: string, tenantId: string, recordId: string) {
  const messages: Prisma.OutboxMessageCreateManyInput[] = [];
  const publish: NexusProducer['publish'] = async (topic, event) => {
    const cause = getCausation();
    const id = reviewId + '-' + String(messages.length).padStart(4, '0');
    messages.push({
      id, tenantId, topic, eventType: event.type, aggregateId: recordId,
      correlationId: reviewId,
      headers: {
        tenantId, source: 'crm-service', eventType: event.type,
        ...(cause && { causationDepth: cause.depth, rootEventId: cause.rootEventId ?? id }),
      },
      payload: event.payload as Prisma.InputJsonValue,
    });
  };
  // Services may catch a rejected publish. Persist the buffered messages
  // explicitly after the service returns so any failure rolls back approval.
  return { messages, producer: { publish } as NexusProducer };
}
