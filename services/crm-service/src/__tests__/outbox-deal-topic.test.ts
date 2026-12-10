import { describe, expect, it } from 'vitest';
import { TOPICS } from '@nexus/kafka';
import { MODEL_TOPIC_MAP, getEventType } from '../prisma.js';

/**
 * `deal.created` is published only by the Prisma extension's outbox write, so
 * this map and this event-type derivation are the whole reason a deal creation
 * reaches Kafka at all. Both are explicit lists, not something derived from the
 * Prisma schema: a model missing from MODEL_TOPIC_MAP publishes nothing, and the
 * relay never sees it because no row is written.
 */
describe('crm outbox topic map', () => {
  it('routes Deal inserts to the deals topic', () => {
    expect(MODEL_TOPIC_MAP.Deal).toBe(TOPICS.DEALS);
  });

  it('derives deal.created from a Deal create', () => {
    expect(getEventType('Deal', 'create')).toBe('deal.created');
  });

  it('derives deal.updated for an upsert and deal.deleted for a delete', () => {
    expect(getEventType('Deal', 'upsert')).toBe('deal.updated');
    expect(getEventType('Deal', 'delete')).toBe('deal.deleted');
  });
});
