import assert from 'node:assert/strict';
import test from 'node:test';
import { NexusEventEnvelope } from './envelope.js';
import { CreateWebhookSubscriptionSchema, UpdateWebhookSubscriptionSchema } from '../../packages/validation/src/integration.schema.js';

test('versioned envelope requires a known name, matching context and tenant', () => {
  const event = {
    eventId: '01947b96-22a4-7fc3-bd9e-a46c4d5bcf27', eventType: 'revenue.quote.approved.v1',
    tenantId: 'tenant', producer: 'revenue', schemaVersion: 1, occurredAt: '2026-01-01T00:00:00Z',
    aggregateType: 'Quote', aggregateId: 'Q1', actorType: 'USER', actorId: 'u',
    correlationId: 'correlation', payload: {},
  };
  assert.ok(NexusEventEnvelope.safeParse(event).success);
  for (const patch of [{ tenantId: '' }, { producer: 'service' }, { eventType: 'revenue.fake.v1' }]) {
    assert.ok(!NexusEventEnvelope.safeParse({ ...event, ...patch }).success);
  }
});

test('webhooks only accept routable public events on create and update', () => {
  for (const schema of [CreateWebhookSubscriptionSchema, UpdateWebhookSubscriptionSchema]) {
    const parse = (name: string) => schema.safeParse({
      name: 'Delivery', targetUrl: 'https://example.com', events: [name],
    }).success;
    assert.ok(parse('deal.won'));
    assert.ok(parse('integration.sync.failed'));
    assert.ok(!parse('fake.event'));
    assert.ok(!parse('auth.governance.audited'));
  }
});
