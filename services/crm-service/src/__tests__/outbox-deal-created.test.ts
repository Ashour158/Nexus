import { describe, expect, it } from 'vitest';
import { shouldOutboxMutation } from '../prisma.js';

/**
 * A deal creation must produce exactly one `deal.created` event.
 *
 * `deals.service.createDeal` publishes it directly with the payload consumers
 * read (`dealId`, numeric `amount`, forecast fields). The generic Prisma
 * extension used to publish the raw row for the same insert as well, so every
 * consumer saw the creation twice: analytics wrote a row with an empty deal id,
 * blueprint-service read `payload.dealId` as undefined, and workflow-service
 * started two executions because the two events carry different event ids.
 *
 * These assertions pin the rule at the only place that can break it. The
 * service-level test in deals.service.test.ts already proves the direct publish
 * happens once, so together they prove the duplicate cannot come back.
 */
describe('outbox publishing rule for deals', () => {
  it('does not outbox a deal create, because createDeal publishes it directly', () => {
    expect(shouldOutboxMutation('Deal', 'create')).toBe(false);
  });

  it('still outboxes deal updates and deletes, which nothing publishes directly', () => {
    expect(shouldOutboxMutation('Deal', 'update')).toBe(true);
    expect(shouldOutboxMutation('Deal', 'delete')).toBe(true);
    expect(shouldOutboxMutation('Deal', 'upsert')).toBe(true);
  });

  it('leaves every other model on the durable outbox path', () => {
    for (const model of ['Contact', 'Account', 'Activity', 'Note', 'Pipeline', 'Stage']) {
      expect(shouldOutboxMutation(model, 'create')).toBe(true);
    }
  });
});
