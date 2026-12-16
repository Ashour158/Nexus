import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ENVELOPE_EVENT_TYPES,
  nexusKafkaEventSchema,
  validateNexusKafkaEvent,
  validateTypedKafkaEvent,
} from '@nexus/shared-types';
import {
  EVENT_CONTRACTS,
  EVENT_TYPES,
  LEGACY_LITERAL_TOPICS,
  getEventContract,
  isKnownEventType,
  topicsForEvent,
} from '@nexus/shared-types';
import { TOPICS } from '../index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EVENTS_DOC = resolve(HERE, '../../../../docs/EVENTS.md');

/** Event types the repo statically publishes, read from the generated contract doc. */
function publishedEventTypes(): string[] {
  const doc = readFileSync(EVENTS_DOC, 'utf8');
  const types = new Set<string>();
  for (const match of doc.matchAll(/^\| `([^`]+)` \| `([^`]+)` \|/gm)) types.add(match[1]!);
  return [...types];
}

/** Discriminator values the field-pinned Zod union accepts. */
function typedDiscriminators(): Set<string> {
  return new Set(
    nexusKafkaEventSchema.options.map((option) => (option.shape.type as { value: string }).value)
  );
}

describe('event catalogue', () => {
  const published = publishedEventTypes();

  it('covers every event type the repository publishes', () => {
    const missing = published.filter((type) => !isKnownEventType(type));
    expect(missing).toEqual([]);
  });

  it('does not invent event types that nothing publishes', () => {
    const known = new Set(EVENT_TYPES as string[]);
    const extra = [...known].filter((type) => !published.includes(type));
    expect(extra).toEqual([]);
  });

  it('routes every event on a registered topic', () => {
    const registered = new Set<string>(Object.values(TOPICS));
    const legacy = new Set<string>(LEGACY_LITERAL_TOPICS);
    const unregistered: string[] = [];
    for (const type of EVENT_TYPES) {
      for (const topic of EVENT_CONTRACTS[type].topics) {
        if (!registered.has(topic) && !legacy.has(topic)) unregistered.push(`${type} → ${topic}`);
      }
    }
    expect(unregistered).toEqual([]);
  });

  it('keeps the legacy literal topics honest: each one is really used', () => {
    const used = new Set(EVENT_TYPES.flatMap((type) => [...EVENT_CONTRACTS[type].topics]));
    for (const legacyTopic of LEGACY_LITERAL_TOPICS) {
      expect(used.has(legacyTopic)).toBe(true);
    }
  });

  it('has a validator for every catalogue entry', () => {
    const typed = typedDiscriminators();
    const envelope = new Set<string>(ENVELOPE_EVENT_TYPES);
    const unvalidated = EVENT_TYPES.filter((type) => !typed.has(type) && !envelope.has(type));
    expect(unvalidated).toEqual([]);
  });

  it('marks an event typed exactly when the typed union knows it', () => {
    const typed = typedDiscriminators();
    for (const type of EVENT_TYPES) {
      const tier = EVENT_CONTRACTS[type].payload;
      if (tier === 'typed') expect(typed.has(type)).toBe(true);
      if (tier === 'envelope') expect(typed.has(type)).toBe(false);
    }
  });

  it('answers routing questions for a known type and none for an unknown one', () => {
    expect(getEventContract('deal.stage_changed')?.topics).toEqual([TOPICS.DEALS]);
    expect(topicsForEvent('record.reassigned')).toEqual([
      TOPICS.ACCOUNTS,
      TOPICS.CONTACTS,
      TOPICS.DEALS,
      TOPICS.LEADS,
    ]);
    expect(getEventContract('nope.not.an.event')).toBeUndefined();
    expect(topicsForEvent('nope.not.an.event')).toEqual([]);
  });
});

describe('validateNexusKafkaEvent', () => {
  const base = {
    eventId: '5f0f5f4e-9c0b-4a1e-8f0a-1c2d3e4f5a6b',
    tenantId: 'tnt_1',
    timestamp: '2026-12-10T00:00:00.000Z',
    version: 1,
    source: 'crm-service',
  };

  it('accepts envelope-tier events that services really publish', () => {
    for (const type of ['account.created', 'account.updated', 'deal.updated', 'contact.updated']) {
      const result = validateNexusKafkaEvent({ ...base, type, payload: { id: 'x' } });
      expect(result.success, `${type} should validate`).toBe(true);
    }
  });

  it('requires clearance evidence and decimal strings on the ERP invoice event', () => {
    const payload = {
      invoiceId: 'inv', invoiceNumber: 'INV-1', accountId: 'account', currency: 'SAR',
      legalEntityId: 'entity', clearanceUuid: 'clearance', issuedAt: new Date().toISOString(),
      customer: { name: 'Buyer', taxId: null }, withholdingTaxAmount: '0.00',
      lines: [{ description: 'Freight', quantity: '1', unitPrice: '904.25', discountAmount: '0', taxRate: '15' }],
    };
    const event = { ...base, type: 'invoice.cleared', payload };
    expect(validateTypedKafkaEvent(event).success).toBe(true);
    expect(validateTypedKafkaEvent({ ...event, payload: { ...payload, clearanceUuid: '' } }).success).toBe(false);
    expect(validateTypedKafkaEvent({ ...event, payload: { ...payload, withholdingTaxAmount: 0 } }).success).toBe(false);
  });

  it('still enforces the field-pinned schema for typed events', () => {
    const good = validateTypedKafkaEvent({
      ...base,
      type: 'deal.stage_changed',
      payload: {
        dealId: 'deal_1',
        previousStageId: 'stage_a',
        newStageId: 'stage_b',
        ownerId: 'usr_1',
        amount: 100,
      },
    });
    expect(good.success).toBe(true);

    const missingStage = validateTypedKafkaEvent({
      ...base,
      type: 'deal.stage_changed',
      payload: { dealId: 'deal_1', ownerId: 'usr_1', amount: 100 },
    });
    expect(missingStage.success).toBe(false);
  });

  it('rejects an unknown event type rather than waving it through', () => {
    expect(validateNexusKafkaEvent({ ...base, type: 'not.a.real.event', payload: {} }).success).toBe(false);
  });

  it('rejects an event that is missing the envelope', () => {
    expect(validateNexusKafkaEvent({ type: 'account.created', tenantId: 'tnt_1' }).success).toBe(false);
  });
});
