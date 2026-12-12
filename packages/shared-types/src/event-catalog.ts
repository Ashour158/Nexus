/**
 * Canonical event catalogue — the single source of truth for "which event types
 * exist, which topic each one travels on, and how precisely its payload is
 * pinned".
 *
 * WHY THIS FILE EXISTS
 * Before it, the answer to "what events exist?" lived in three places that could
 * disagree: the Zod union in `event-schemas.ts` (47 types), the `TOPICS` map in
 * `@nexus/kafka` (20 topics), and `docs/EVENTS.md`, which is generated from a
 * static scan of every publisher and consumer. The union covered 47 of the 102
 * event types the repo actually publishes, so `validateNexusKafkaEvent()`
 * rejected real production events such as `account.created` and `deal.updated`.
 * A consumer that validated an inbound event against the shared contract failed
 * on events its own siblings published.
 *
 * TWO CONTRACT TIERS, STATED HONESTLY
 * - `typed`: a hand-written Zod payload schema in `event-schemas.ts` that pins the
 *   fields the event carries. Use this tier for events a consumer reads fields
 *   from.
 * - `envelope`: the event type, topic and version are pinned, and the payload is
 *   validated as a JSON object, but its individual fields are NOT pinned yet.
 *   These are events that are published and routed today but whose payload
 *   shape has not been contractually frozen. They are listed explicitly so the
 *   gap is visible rather than implied. Promoting one to `typed` is a
 *   self-contained change: add the schema, flip the tier here.
 *
 * Consumers that need a field guarantee should check `payloadTier(type)` rather
 * than assume every known event is fully typed.
 */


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

/**
 * Every event type this repository publishes, with its topic and payload tier.
 *
 * Regenerate the type list with `node scripts/check-event-contracts.mjs` (which
 * writes `docs/EVENTS.md`) and compare against `EVENT_CONTRACTS`: the
 * `event-catalog.test.ts` contract test fails when the two drift apart in either
 * direction.
 */
export const EVENT_CONTRACTS = {
  'account.archived': { type: 'account.archived', topics: ['nexus.crm.accounts'], version: 1, payload: 'envelope' },
  'account.created': { type: 'account.created', topics: ['nexus.crm.accounts'], version: 1, payload: 'envelope' },
  'account.merged': { type: 'account.merged', topics: ['nexus.crm.accounts'], version: 1, payload: 'envelope' },
  'account.restored': { type: 'account.restored', topics: ['nexus.crm.accounts'], version: 1, payload: 'envelope' },
  'account.updated': { type: 'account.updated', topics: ['nexus.crm.accounts'], version: 1, payload: 'envelope' },
  'activity.completed': { type: 'activity.completed', topics: ['nexus.crm.activities'], version: 1, payload: 'typed' },
  'activity.created': { type: 'activity.created', topics: ['nexus.crm.activities'], version: 1, payload: 'typed' },
  'activity.overdue': { type: 'activity.overdue', topics: ['nexus.crm.activities'], version: 1, payload: 'envelope' },
  'approval.request.approved': { type: 'approval.request.approved', topics: ['nexus.automation.workflows'], version: 1, payload: 'envelope' },
  'approval.request.created': { type: 'approval.request.created', topics: ['nexus.automation.workflows'], version: 1, payload: 'envelope' },
  'approval.request.escalated': { type: 'approval.request.escalated', topics: ['nexus.automation.workflows'], version: 1, payload: 'envelope' },
  'approval.request.rejected': { type: 'approval.request.rejected', topics: ['nexus.automation.workflows'], version: 1, payload: 'envelope' },
  'approval.step.advanced': { type: 'approval.step.advanced', topics: ['nexus.automation.workflows'], version: 1, payload: 'envelope' },
  'approval.step.delegated': { type: 'approval.step.delegated', topics: ['nexus.automation.workflows'], version: 1, payload: 'envelope' },
  'auth.governance.audited': { type: 'auth.governance.audited', topics: ['nexus.compliance.audit'], version: 1, payload: 'envelope' },
  'blueprint.playbook.created': { type: 'blueprint.playbook.created', topics: ['nexus.blueprint.events'], version: 1, payload: 'typed' },
  'blueprint.playbook.updated': { type: 'blueprint.playbook.updated', topics: ['nexus.blueprint.events'], version: 1, payload: 'typed' },
  'blueprint.sla.breached': { type: 'blueprint.sla.breached', topics: ['nexus.blueprint.events'], version: 1, payload: 'envelope' },
  'blueprint.stage.notification': { type: 'blueprint.stage.notification', topics: ['nexus.platform.notifications'], version: 1, payload: 'envelope' },
  'blueprint.stage.upserted': { type: 'blueprint.stage.upserted', topics: ['nexus.blueprint.events'], version: 1, payload: 'typed' },
  // Envelope, not typed: the payload is emitted per tenant and carries the tenant and
  // the reason the sweep could not check it, but its fields are not frozen yet. Listed
  // here rather than only in docs/EVENTS.md because the catalogue is what the repo
  // treats as "this event type exists" - a published type missing from it makes
  // isKnownEventType() answer no for an event this service really sends.
  'blueprint.sweep.degraded': { type: 'blueprint.sweep.degraded', topics: ['nexus.blueprint.events'], version: 1, payload: 'envelope' },
  'blueprint.transition.completed': { type: 'blueprint.transition.completed', topics: ['nexus.blueprint.events'], version: 1, payload: 'envelope' },
  'blueprint.transition.created': { type: 'blueprint.transition.created', topics: ['nexus.blueprint.events'], version: 1, payload: 'envelope' },
  'blueprint.transition.function': { type: 'blueprint.transition.function', topics: ['nexus.blueprint.events'], version: 1, payload: 'envelope' },
  'blueprint.transition.notification': { type: 'blueprint.transition.notification', topics: ['nexus.platform.notifications'], version: 1, payload: 'envelope' },
  'cadence.enrolled': { type: 'cadence.enrolled', topics: ['nexus.automation.workflows'], version: 1, payload: 'envelope' },
  'cadence.step.failed': { type: 'cadence.step.failed', topics: ['nexus.automation.workflows'], version: 1, payload: 'envelope' },
  'cadence.step.processed': { type: 'cadence.step.processed', topics: ['nexus.automation.workflows'], version: 1, payload: 'envelope' },
  'call.logged': { type: 'call.logged', topics: ['nexus.comms.calls'], version: 1, payload: 'envelope' },
  'call.scored': { type: 'call.scored', topics: ['nexus.comms.calls'], version: 1, payload: 'envelope' },
  'campaign.member_added': { type: 'campaign.member_added', topics: ['nexus.analytics.events'], version: 1, payload: 'envelope' },
  'commission.approved': { type: 'commission.approved', topics: ['nexus.finance.commissions'], version: 1, payload: 'typed' },
  'commission.calculated': { type: 'commission.calculated', topics: ['nexus.finance.commissions'], version: 1, payload: 'typed' },
  'commission.clawback': { type: 'commission.clawback', topics: ['nexus.finance.commissions'], version: 1, payload: 'typed' },
  'contact.archived': { type: 'contact.archived', topics: ['nexus.crm.contacts'], version: 1, payload: 'envelope' },
  'contact.created': { type: 'contact.created', topics: ['nexus.crm.contacts'], version: 1, payload: 'typed' },
  'contact.merged': { type: 'contact.merged', topics: ['nexus.crm.contacts'], version: 1, payload: 'envelope' },
  'contact.restored': { type: 'contact.restored', topics: ['nexus.crm.contacts'], version: 1, payload: 'envelope' },
  'contact.updated': { type: 'contact.updated', topics: ['nexus.crm.contacts'], version: 1, payload: 'envelope' },
  'contract.created': { type: 'contract.created', topics: ['nexus.finance.contracts'], version: 1, payload: 'envelope' },
  'contract.deleted': { type: 'contract.deleted', topics: ['nexus.finance.contracts'], version: 1, payload: 'envelope' },
  'contract.signed': { type: 'contract.signed', topics: ['nexus.finance.contracts'], version: 1, payload: 'envelope' },
  'contract.terminated': { type: 'contract.terminated', topics: ['nexus.finance.contracts'], version: 1, payload: 'envelope' },
  'credit_note.issued': { type: 'credit_note.issued', topics: ['nexus.finance.invoices'], version: 1, payload: 'envelope' },
  'data.ownership.transfer': { type: 'data.ownership.transfer', topics: ['data.ownership.transfer'], version: 1, payload: 'envelope' },
  'deal.archived': { type: 'deal.archived', topics: ['nexus.crm.deals'], version: 1, payload: 'envelope' },
  'deal.assigned': { type: 'deal.assigned', topics: ['nexus.crm.deals'], version: 1, payload: 'envelope' },
  'deal.at_risk': { type: 'deal.at_risk', topics: ['nexus.crm.deals'], version: 1, payload: 'envelope' },
  'deal.created': { type: 'deal.created', topics: ['nexus.crm.deals'], version: 1, payload: 'typed' },
  'deal.lost': { type: 'deal.lost', topics: ['nexus.crm.deals'], version: 1, payload: 'typed' },
  'deal.meddic_updated': { type: 'deal.meddic_updated', topics: ['nexus.crm.deals'], version: 1, payload: 'envelope' },
  'deal.reopened': { type: 'deal.reopened', topics: ['nexus.crm.deals'], version: 1, payload: 'envelope' },
  'deal.restored': { type: 'deal.restored', topics: ['nexus.crm.deals'], version: 1, payload: 'envelope' },
  'deal.rotten': { type: 'deal.rotten', topics: ['nexus.crm.deals'], version: 1, payload: 'envelope' },
  'deal.stage_changed': { type: 'deal.stage_changed', topics: ['nexus.crm.deals'], version: 1, payload: 'typed' },
  'deal.team.updated': { type: 'deal.team.updated', topics: ['nexus.crm.deals'], version: 1, payload: 'envelope' },
  'deal.updated': { type: 'deal.updated', topics: ['nexus.crm.deals'], version: 1, payload: 'envelope' },
  'deal.won': { type: 'deal.won', topics: ['nexus.crm.deals'], version: 1, payload: 'typed' },
  'email.replied': { type: 'email.replied', topics: ['nexus.comms.emails'], version: 1, payload: 'envelope' },
  'email.send.requested': { type: 'email.send.requested', topics: ['nexus.comms.email-send'], version: 1, payload: 'envelope' },
  'email.sent': { type: 'email.sent', topics: ['nexus.comms.emails'], version: 1, payload: 'envelope' },
  'forecast.reviewed': { type: 'forecast.reviewed', topics: ['nexus.analytics.events'], version: 1, payload: 'envelope' },
  'forecast.submitted': { type: 'forecast.submitted', topics: ['nexus.analytics.events'], version: 1, payload: 'envelope' },
  'gdpr.erasure.requested': { type: 'gdpr.erasure.requested', topics: ['gdpr.erasure.requested'], version: 1, payload: 'typed' },
  'gdpr.export.requested': { type: 'gdpr.export.requested', topics: ['gdpr.export.requested'], version: 1, payload: 'typed' },
  'integration.sync.completed': { type: 'integration.sync.completed', topics: ['nexus.integration.events'], version: 1, payload: 'typed' },
  'integration.sync.failed': { type: 'integration.sync.failed', topics: ['nexus.integration.events'], version: 1, payload: 'typed' },
  'integration.sync.started': { type: 'integration.sync.started', topics: ['nexus.integration.events'], version: 1, payload: 'typed' },
  'invoice.created': { type: 'invoice.created', topics: ['nexus.finance.invoices'], version: 1, payload: 'typed' },
  'invoice.paid': { type: 'invoice.paid', topics: ['nexus.finance.payments'], version: 1, payload: 'typed' },
  'invoice.sent': { type: 'invoice.sent', topics: ['nexus.finance.invoices'], version: 1, payload: 'envelope' },
  'journey.enrolled': { type: 'journey.enrolled', topics: ['nexus.automation.workflows'], version: 1, payload: 'envelope' },
  'kb.article.deleted': { type: 'kb.article.deleted', topics: ['nexus.knowledge.articles'], version: 1, payload: 'envelope' },
  'lead.archived': { type: 'lead.archived', topics: ['nexus.crm.leads'], version: 1, payload: 'envelope' },
  'lead.assigned': { type: 'lead.assigned', topics: ['nexus.crm.leads'], version: 1, payload: 'envelope' },
  'lead.captured': { type: 'lead.captured', topics: ['nexus.crm.leads'], version: 1, payload: 'envelope' },
  'lead.converted': { type: 'lead.converted', topics: ['nexus.crm.leads'], version: 1, payload: 'typed' },
  'lead.created': { type: 'lead.created', topics: ['nexus.crm.leads'], version: 1, payload: 'typed' },
  'lead.restored': { type: 'lead.restored', topics: ['nexus.crm.leads'], version: 1, payload: 'envelope' },
  'lead.updated': { type: 'lead.updated', topics: ['nexus.crm.leads'], version: 1, payload: 'envelope' },
  'note.mentioned': { type: 'note.mentioned', topics: ['nexus.platform.notifications'], version: 1, payload: 'envelope' },
  'notification.created': { type: 'notification.created', topics: ['nexus.platform.notifications'], version: 1, payload: 'envelope' },
  'notification.requested': { type: 'notification.requested', topics: ['nexus.platform.notifications'], version: 1, payload: 'envelope' },
  'order.requested': { type: 'order.requested', topics: ['nexus.finance.contracts'], version: 1, payload: 'envelope' },
  'payment.received': { type: 'payment.received', topics: ['nexus.finance.payments'], version: 1, payload: 'envelope' },
  'portal.case.commented': { type: 'portal.case.commented', topics: ['nexus.crm.activities'], version: 1, payload: 'envelope' },
  'portal.case.submitted': { type: 'portal.case.submitted', topics: ['nexus.crm.activities'], version: 1, payload: 'envelope' },
  'portal.deal.registered': { type: 'portal.deal.registered', topics: ['nexus.crm.leads'], version: 1, payload: 'envelope' },
  'portal.engagement': { type: 'portal.engagement', topics: ['nexus.crm.activities'], version: 1, payload: 'envelope' },
  'quote.discount_request.created': { type: 'quote.discount_request.created', topics: ['nexus.finance.quotes'], version: 1, payload: 'envelope' },
  'record.reassigned': { type: 'record.reassigned', topics: ['nexus.crm.accounts', 'nexus.crm.contacts', 'nexus.crm.deals', 'nexus.crm.leads'], version: 1, payload: 'envelope' },
  'records.bulk.reassigned': { type: 'records.bulk.reassigned', topics: ['nexus.crm.accounts', 'nexus.crm.contacts', 'nexus.crm.deals', 'nexus.crm.leads'], version: 1, payload: 'typed' },
  'sla.breached': { type: 'sla.breached', topics: ['nexus.automation.workflows'], version: 1, payload: 'envelope' },
  'subscription.activated': { type: 'subscription.activated', topics: ['nexus.finance.payments'], version: 1, payload: 'envelope' },
  'subscription.cancelled': { type: 'subscription.cancelled', topics: ['nexus.finance.payments'], version: 1, payload: 'envelope' },
  'subscription.creation_failed': { type: 'subscription.creation_failed', topics: ['nexus.finance.contracts'], version: 1, payload: 'envelope' },
  'subscription.dunning': { type: 'subscription.dunning', topics: ['nexus.finance.payments'], version: 1, payload: 'envelope' },
  'subscription.past_due': { type: 'subscription.past_due', topics: ['nexus.finance.payments'], version: 1, payload: 'envelope' },
  'subscription.payment_retry': { type: 'subscription.payment_retry', topics: ['nexus.finance.payments'], version: 1, payload: 'envelope' },
  'subscription.renewed': { type: 'subscription.renewed', topics: ['nexus.finance.payments'], version: 1, payload: 'envelope' },
  'whatsapp.received': { type: 'whatsapp.received', topics: ['nexus.comms.calls'], version: 1, payload: 'envelope' },
  'whatsapp.sent': { type: 'whatsapp.sent', topics: ['nexus.comms.calls'], version: 1, payload: 'envelope' },
  'workflow.branch.start': { type: 'workflow.branch.start', topics: ['nexus.automation.workflows'], version: 1, payload: 'typed' },
  'workflow.completed': { type: 'workflow.completed', topics: ['nexus.automation.workflows'], version: 1, payload: 'envelope' },
} as const satisfies Record<string, EventContract>;

export type KnownEventType = keyof typeof EVENT_CONTRACTS;

/** All known event types, in stable alphabetical order. */
export const EVENT_TYPES = Object.keys(EVENT_CONTRACTS) as KnownEventType[];

/**
 * Topics that are registered in `TOPICS` (`@nexus/kafka`) plus the literal
 * topics that predate the catalogue.
 *
 * These four literals are real, in-use topic strings that are NOT registered in
 * `TOPICS`. They are carried here so the catalogue reflects what the wire
 * actually does, and so the contract test can tell an old literal apart from a
 * NEW unregistered topic (which fails the test). Each is a known piece of debt,
 * not a pattern to copy:
 *   - `gdpr.erasure.requested`, `gdpr.export.requested`: auth-service publishes
 *     the GDPR request on a topic named after the event, and the per-service
 *     GDPR erasure consumers subscribe to that literal. Deliberate, documented
 *     at the publisher, and works — but it is not in `TOPICS`.
 *   - `data.ownership.transfer`: same shape, published by auth-service.
 *   - `nexus.knowledge.articles`: a real topic used by knowledge-service and
 *     subscribed to by search-service, simply never registered in `TOPICS`.
 */
export const LEGACY_LITERAL_TOPICS = [
  'gdpr.erasure.requested',
  'gdpr.export.requested',
  'data.ownership.transfer',
  'nexus.knowledge.articles',
] as const;

/** Look up a contract by event type. Returns undefined for an unknown type. */
export function getEventContract(type: string): EventContract | undefined {
  return (EVENT_CONTRACTS as Record<string, EventContract>)[type];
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
