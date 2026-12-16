import { EVENT_CONTRACTS, type KnownEventType } from './event-registry.generated.js';
export * from './event-registry.generated.js';

export type EventPayloadTier = 'typed' | 'envelope';

export interface EventContract {
  /** Event type discriminant, e.g. `deal.stage_changed`. */
  readonly type: string;
  /**
   * Topic(s) this event is published on. Almost every event has exactly one.
   * `record.reassigned` is published on the topic of the record's own domain
   * (leads/deals/accounts/contacts), so it legitimately has four.
   */
  readonly topics: readonly string[];
  /** Schema version carried in the event envelope. */
  readonly version: number;
  readonly payload: EventPayloadTier;
}

/** @deprecated All live wire topics are now registered in TOPICS. */
export const LEGACY_LITERAL_TOPICS: readonly string[] = [];

/** Look up a contract by event type. Returns undefined for an unknown type. */
export function getEventContract(type: string): EventContract | undefined {
  return isKnownEventType(type) ? EVENT_CONTRACTS[type] : undefined;
}

/** Whether `type` is a known event type. */
export function isKnownEventType(type: string): type is KnownEventType {
  return Object.prototype.hasOwnProperty.call(EVENT_CONTRACTS, type);
}

/**
 * The topic(s) an event type travels on, or an empty array when the type is
 * unknown. Publishers that hold only the event type can use this to route
 * without a second switch statement.
 */
export function topicsForEvent(type: string): readonly string[] {
  return getEventContract(type)?.topics ?? [];
}

/** Payload tier for an event type, or undefined when the type is unknown. */
export function payloadTier(type: string): EventPayloadTier | undefined {
  return getEventContract(type)?.payload;
}

/** Schema version for an event type, or undefined when the type is unknown. */
export function eventVersion(type: string): number | undefined {
  return getEventContract(type)?.version;
}
