import { NexusConsumer, TOPICS } from '@nexus/kafka';
import type { CrmPrisma } from '../prisma.js';
import { tenantBound } from './tenant-bound.js';

/**
 * Unified customer-journey timeline projector (additive, idempotent, fail-open).
 *
 * The finance-timeline consumer only projects finance/quote events into the
 * shared {@link CrmPrisma.activity} store. This consumer complements it by
 * projecting the *other* external engagement sources so the account / contact
 * journey is complete:
 *   - email events    (TOPICS.EMAILS: email.sent / email.received / email.replied)
 *   - portal events   (TOPICS.ACTIVITIES: portal.engagement)
 *   - call events     (TOPICS.CALLS: call.logged)
 *   - whatsapp events (TOPICS.CALLS: whatsapp.sent / whatsapp.received)
 *   - deal lifecycle  (TOPICS.DEALS: deal.created / deal.stage_changed)
 *
 * Internal `activity.created` / `activity.completed` events are intentionally
 * NOT projected — those describe rows that already live in the Activity table
 * (surfaced directly by getAccountTimeline / getContactTimeline), so projecting
 * them would double-count. Only sources that do not already have an Activity
 * row are projected here.
 *
 * The projected rows are tagged `customFields.timelineSource = 'email' | 'portal'`
 * and de-duplicated on `customFields.sourceEventId`, mirroring the finance
 * projector so getAccountTimeline / getContactTimeline surface them for free.
 */

const EMAIL_TIMELINE_EVENTS = ['email.sent', 'email.received', 'email.replied'] as const;
const PORTAL_TIMELINE_EVENTS = ['portal.engagement'] as const;
// Telephony calls (comm-service CTI). `call.logged` is a distinct event only the
// telephony channel emits, so projecting it never double-counts internal
// activity.created rows.
const CALL_TIMELINE_EVENTS = ['call.logged'] as const;
// WhatsApp messaging. `whatsapp.sent` (comm-service, outbound, carries crm ids)
// and `whatsapp.received` (notification-service, inbound, phone-only) both flow
// on TOPICS.CALLS. Distinct event types, so projecting them never double-counts
// internal activity.created rows. crm has no WHATSAPP ActivityType, so these
// project as NOTE (see activityTypeFor).
const WHATSAPP_TIMELINE_EVENTS = ['whatsapp.sent', 'whatsapp.received'] as const;
// Deal lifecycle. `deal.created` is published by crm's own outbox relay for every
// Deal insert (REST and GraphQL alike) and directly by deals-service, and
// `deal.stage_changed` is published by moveDealToStage. Nothing projected either
// of them, which is why a brand-new deal's timeline tab was empty while the tab
// itself promised "activities, quotes and stage changes".
const DEAL_TIMELINE_EVENTS = ['deal.created', 'deal.stage_changed'] as const;

type TimelineSource = 'email' | 'portal' | 'call' | 'whatsapp' | 'deal';

type EngagementEvent = {
  id?: string;
  /** The relay's own event id, set on every envelope it publishes. */
  eventId?: string;
  type?: string;
  tenantId?: string;
  occurredAt?: string;
  payload?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};

type ProjectionResult =
  | { status: 'projected'; activityId: string; sourceEventId: string }
  | { status: 'duplicate'; sourceEventId: string }
  | { status: 'ignored'; reason: string };

function stringField(source: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = source?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function eventPayload(event: EngagementEvent): Record<string, unknown> {
  return event.payload && typeof event.payload === 'object' ? event.payload : {};
}

function eventMetadata(event: EngagementEvent): Record<string, unknown> {
  const payload = eventPayload(event);
  const nested = payload.metadata;
  return {
    ...(event.metadata && typeof event.metadata === 'object' ? event.metadata : {}),
    ...(nested && typeof nested === 'object' ? (nested as Record<string, unknown>) : {}),
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'P2002'
  );
}

function timelineSourceFor(type: string): TimelineSource | null {
  if ((EMAIL_TIMELINE_EVENTS as readonly string[]).includes(type)) return 'email';
  if ((PORTAL_TIMELINE_EVENTS as readonly string[]).includes(type)) return 'portal';
  if ((CALL_TIMELINE_EVENTS as readonly string[]).includes(type)) return 'call';
  if ((WHATSAPP_TIMELINE_EVENTS as readonly string[]).includes(type)) return 'whatsapp';
  if ((DEAL_TIMELINE_EVENTS as readonly string[]).includes(type)) return 'deal';
  return null;
}

/**
 * Derive a stable source-event id for idempotency. Prefers an explicit event id,
 * then metadata.sourceEventId, then a deterministic composite of the natural key
 * (messageId / entityId + action) so retries de-dupe even without an event id.
 */
function sourceEventId(event: EngagementEvent, type: string, payload: Record<string, unknown>, metadata: Record<string, unknown>): string | undefined {
  const explicit =
    stringField(metadata, 'sourceEventId') ??
    stringField(payload, 'sourceEventId') ??
    event.id ??
    stringField(payload, 'eventId') ??
    stringField(payload, 'messageId');
  if (explicit) return explicit;

  // Telephony calls key on the provider call SID.
  if (type === 'call.logged') {
    const sid = stringField(payload, 'providerCallSid') ?? stringField(payload, 'callSid');
    if (sid) return `call:${sid}`;
  }

  // Deal lifecycle has a natural key, and it is the one that survives a
  // republication: one `deal.created` per deal, and a stage move is identified by
  // the pair of stages it moved between. Using the event id alone would write a
  // second timeline row whenever the relay republished the same outbox row.
  if (type.startsWith('deal.')) {
    const dealId = stringField(payload, 'dealId') ?? stringField(payload, 'id');
    if (dealId) {
      if (type === 'deal.created') return `deal:${dealId}:created`;
      const from = stringField(payload, 'previousStageId') ?? 'none';
      const to = stringField(payload, 'newStageId') ?? stringField(payload, 'stageId') ?? 'none';
      const at = stringField(payload, 'occurredAt') ?? event.occurredAt ?? event.eventId ?? '';
      return `deal:${dealId}:stage:${from}:${to}:${at}`;
    }
  }

  // Portal engagement has no natural event id — build one from its natural key.
  if (type === 'portal.engagement') {
    const entityId = stringField(payload, 'entityId');
    const action = stringField(payload, 'action');
    const occurredAt = stringField(payload, 'occurredAt') ?? event.occurredAt;
    if (entityId && action) {
      return `portal:${entityId}:${action}:${occurredAt ?? ''}`;
    }
  }
  return undefined;
}

function titleForEvent(type: string, payload: Record<string, unknown>): string {
  switch (type) {
    case 'email.sent':
      return `Email sent${stringField(payload, 'subject') ? `: ${stringField(payload, 'subject')}` : ''}`;
    case 'email.received':
      return `Email received${stringField(payload, 'subject') ? `: ${stringField(payload, 'subject')}` : ''}`;
    case 'email.replied':
      return 'Email replied';
    case 'portal.engagement':
      return stringField(payload, 'subject') ?? 'Portal engagement';
    case 'call.logged': {
      const direction = stringField(payload, 'direction');
      const outcome = stringField(payload, 'outcome');
      const dir = direction === 'inbound' ? 'Inbound call' : 'Outbound call';
      return outcome ? `${dir} — ${outcome}` : dir;
    }
    case 'whatsapp.sent':
    case 'whatsapp.received': {
      const verb = type === 'whatsapp.sent' ? 'WhatsApp sent' : 'WhatsApp received';
      const body = stringField(payload, 'body');
      const snippet = body ? (body.length > 80 ? `${body.slice(0, 80)}…` : body) : undefined;
      return snippet ? `${verb}: ${snippet}` : verb;
    }
    case 'deal.created':
      return stringField(payload, 'name') ? `Deal created: ${stringField(payload, 'name')}` : 'Deal created';
    case 'deal.stage_changed': {
      const from = stringField(payload, 'previousStageName') ?? stringField(payload, 'previousStageId');
      const to = stringField(payload, 'newStageName') ?? stringField(payload, 'newStageId');
      return from && to ? `Stage moved: ${from} to ${to}` : 'Deal stage changed';
    }
    default:
      return type.replaceAll('.', ' ');
  }
}

function descriptionForEvent(type: string, payload: Record<string, unknown>): string | null {
  if (type.startsWith('email.')) {
    const from = stringField(payload, 'from');
    const to = stringField(payload, 'to');
    const direction = stringField(payload, 'direction');
    return [
      direction ? `Direction: ${direction}` : undefined,
      from ? `From: ${from}` : undefined,
      to ? `To: ${to}` : undefined,
    ]
      .filter(Boolean)
      .join(' | ') || null;
  }
  if (type === 'portal.engagement') {
    const action = stringField(payload, 'action');
    const entityType = stringField(payload, 'entityType');
    const reason = stringField(payload, 'reason');
    return [
      action ? `Action: ${action}` : undefined,
      entityType ? `Entity: ${entityType}` : undefined,
      reason ? `Reason: ${reason}` : undefined,
    ]
      .filter(Boolean)
      .join(' | ') || null;
  }
  if (type === 'call.logged') {
    const direction = stringField(payload, 'direction');
    const durationRaw = payload.durationSec;
    const duration = typeof durationRaw === 'number' ? `${durationRaw}s` : undefined;
    const to = stringField(payload, 'toNumber');
    const from = stringField(payload, 'fromNumber');
    return [
      direction ? `Direction: ${direction}` : undefined,
      duration ? `Duration: ${duration}` : undefined,
      from ? `From: ${from}` : undefined,
      to ? `To: ${to}` : undefined,
    ]
      .filter(Boolean)
      .join(' | ') || null;
  }
  if (type === 'deal.created') {
    const amount = payload.amount;
    const currency = stringField(payload, 'currency');
    return [
      amount !== undefined && amount !== null ? `Amount: ${String(amount)}${currency ? ` ${currency}` : ''}` : undefined,
      stringField(payload, 'pipelineId') ? `Pipeline: ${stringField(payload, 'pipelineId')}` : undefined,
      stringField(payload, 'stageId') ? `Stage: ${stringField(payload, 'stageId')}` : undefined,
    ]
      .filter(Boolean)
      .join(' | ') || null;
  }
  if (type === 'deal.stage_changed') {
    return [
      stringField(payload, 'previousStageId') ? `From: ${stringField(payload, 'previousStageId')}` : undefined,
      stringField(payload, 'newStageId') ? `To: ${stringField(payload, 'newStageId')}` : undefined,
    ]
      .filter(Boolean)
      .join(' | ') || null;
  }
  if (type.startsWith('whatsapp.')) {
    const direction =
      stringField(payload, 'direction') ?? (type === 'whatsapp.sent' ? 'outbound' : 'inbound');
    const to = stringField(payload, 'toNumber');
    const from = stringField(payload, 'from') ?? stringField(payload, 'fromNumber');
    const body = stringField(payload, 'body');
    return [
      direction ? `Direction: ${direction}` : undefined,
      from ? `From: ${from}` : undefined,
      to ? `To: ${to}` : undefined,
      body ? `Message: ${body}` : undefined,
    ]
      .filter(Boolean)
      .join(' | ') || null;
  }
  return null;
}

/**
 * Project a single engagement event into the Activity timeline store.
 * Idempotent (de-dupes on customFields.sourceEventId) and fail-open at the
 * caller. Ignored when it cannot be anchored to a CRM record.
 */
/**
 * Best-effort inbound-WhatsApp contact resolution. `whatsapp.received` carries a
 * phone number only (no CRM ids), so we look the sender up against crm's own
 * Contact table (tenant-scoped, on phone/mobile). Fail-open: any error yields
 * `undefined` and the event is simply skipped upstream.
 */
async function resolveContactIdByPhone(
  prisma: Pick<CrmPrisma, 'contact'>,
  tenantId: string,
  phone: string
): Promise<string | undefined> {
  try {
    const contact = (await prisma.contact.findFirst({
      where: {
        tenantId,
        OR: [{ phone }, { mobile: phone }],
      },
      select: { id: true },
    } as never)) as { id: string } | null;
    return contact?.id;
  } catch {
    return undefined;
  }
}

/**
 * The score of a call, written onto the call's own timeline row.
 *
 * `call.logged` projects the call as an Activity keyed by `call:<providerCallSid>`.
 * A score arrives later, after transcription, so it is an update to that row and
 * not a new one: a second row would show the same call twice, once without a
 * score. Idempotent by construction - re-applying a score sets the same values.
 */
async function applyCallScore(
  prisma: Pick<CrmPrisma, 'activity'>,
  event: EngagementEvent
): Promise<ProjectionResult> {
  const payload = eventPayload(event);
  const tenantId = event.tenantId ?? stringField(payload, 'tenantId');
  const sid = stringField(payload, 'providerCallSid') ?? stringField(payload, 'callSid');
  const score = typeof payload.score === 'number' ? payload.score : null;

  if (!tenantId) return { status: 'ignored', reason: 'missing_tenant' };
  if (!sid) return { status: 'ignored', reason: 'missing_call_sid' };
  if (score === null) return { status: 'ignored', reason: 'missing_score' };

  const sourceEventId = `call:${sid}`;
  const existing = (await prisma.activity.findFirst({
    where: {
      tenantId,
      type: 'CALL',
      customFields: { path: ['sourceEventId'], equals: sourceEventId },
    },
    select: { id: true, customFields: true },
  } as never)) as { id: string; customFields: unknown } | null;

  if (!existing) return { status: 'ignored', reason: 'no_call_activity' };

  const current =
    existing.customFields && typeof existing.customFields === 'object'
      ? (existing.customFields as Record<string, unknown>)
      : {};
  const reasons = Array.isArray(payload.reasons) ? payload.reasons : [];
  const scoredAt = stringField(payload, 'scoredAt') ?? event.occurredAt ?? new Date().toISOString();

  await prisma.activity.update({
    where: { id: existing.id },
    data: {
      customFields: { ...current, callScore: score, callScoreReasons: reasons, callScoredAt: scoredAt },
    },
  } as never);

  return { status: 'projected', activityId: existing.id, sourceEventId };
}

export async function projectEngagementTimelineEvent(
  prisma: Pick<CrmPrisma, 'activity' | 'contact'>,
  event: EngagementEvent
): Promise<ProjectionResult> {
  const type = event.type;
  if (!type) return { status: 'ignored', reason: 'missing_type' };
  if (type === 'call.scored') return applyCallScore(prisma, event);
  const timelineSource = timelineSourceFor(type);
  if (!timelineSource) return { status: 'ignored', reason: 'unsupported_event' };

  const payload = eventPayload(event);
  const metadata = eventMetadata(event);
  const tenantId = event.tenantId ?? stringField(payload, 'tenantId') ?? stringField(metadata, 'tenantId');
  if (!tenantId) return { status: 'ignored', reason: 'missing_tenant' };

  // Anchor to a CRM record. Portal engagement on an ACCOUNT link carries
  // accountId directly; other portal links carry relatedEntityId only, which we
  // cannot anchor, so they are ignored (fail-open, no noise).
  const accountId = stringField(payload, 'accountId');
  let contactId = stringField(payload, 'contactId');
  const dealId =
    stringField(payload, 'dealId') ??
    stringField(payload, 'opportunityId') ??
    // crm's outbox payload is the Deal row itself, so the id is `id`.
    (timelineSource === 'deal' ? stringField(payload, 'id') : undefined);

  // Inbound WhatsApp is phone-only (no CRM ids). Best-effort resolve the sender
  // to a Contact by phone/mobile; if unresolved, skip rather than create an
  // unanchored timeline row.
  if (timelineSource === 'whatsapp' && !accountId && !contactId && !dealId) {
    const phone = stringField(payload, 'from') ?? stringField(payload, 'fromNumber');
    if (phone) {
      contactId = await resolveContactIdByPhone(prisma, tenantId, phone);
    }
  }

  if (!accountId && !contactId && !dealId) {
    return { status: 'ignored', reason: 'missing_crm_anchor' };
  }

  const sourceId = sourceEventId(event, type, payload, metadata);
  if (!sourceId) return { status: 'ignored', reason: 'missing_source_event_id' };

  const existing = await prisma.activity.findFirst({
    where: {
      tenantId,
      customFields: {
        path: ['sourceEventId'],
        equals: sourceId,
      },
    },
    select: { id: true },
  } as never);
  if (existing) return { status: 'duplicate', sourceEventId: sourceId };

  const actorId =
    stringField(payload, 'ownerId') ??
    stringField(payload, 'actorId') ??
    stringField(metadata, 'actorId') ??
    stringField(payload, 'agentUserId') ??
    stringField(payload, 'source') ??
    'system';
  const occurredAt =
    stringField(payload, 'occurredAt') ?? stringField(payload, 'endedAt') ?? event.occurredAt ?? new Date().toISOString();
  // crm's ActivityType enum has no WHATSAPP member, so WhatsApp projects as NOTE
  // (the timelineSource customField distinguishes it downstream).
  // crm's ActivityType enum has no DEAL member either, so deal lifecycle rows
  // project as NOTE too; `timelineSource: 'deal'` is what distinguishes them.
  const activityType =
    timelineSource === 'email' ? 'EMAIL' : timelineSource === 'call' ? 'CALL' : 'NOTE';

  try {
    const activity = (await prisma.activity.create({
      data: {
        tenantId,
        ownerId: actorId,
        accountId,
        contactId,
        dealId,
        type: activityType,
        subject: titleForEvent(type, payload),
        description: descriptionForEvent(type, payload),
        status: 'COMPLETED',
        priority: 'NORMAL',
        createdAt: new Date(occurredAt),
        updatedAt: new Date(),
        customFields: {
          timelineSource,
          sourceEventId: sourceId,
          sourceEventType: type,
          projectionVersion: 1,
          projectionIdempotencyVersion: 1,
          correlationId: stringField(metadata, 'correlationId') ?? stringField(payload, 'correlationId'),
          // Email-specific
          messageId: stringField(payload, 'messageId'),
          threadId: stringField(payload, 'threadId'),
          direction:
            stringField(payload, 'direction') ??
            (timelineSource === 'whatsapp'
              ? type === 'whatsapp.sent'
                ? 'outbound'
                : 'inbound'
              : undefined),
          // WhatsApp-specific
          whatsappFrom:
            timelineSource === 'whatsapp'
              ? stringField(payload, 'from') ?? stringField(payload, 'fromNumber')
              : undefined,
          whatsappTo: timelineSource === 'whatsapp' ? stringField(payload, 'toNumber') : undefined,
          // Portal-specific
          portalAction: stringField(payload, 'action'),
          portalEntityType: stringField(payload, 'entityType'),
          portalEntityId: stringField(payload, 'entityId'),
        },
      },
      select: { id: true },
    } as never)) as { id: string };

    return { status: 'projected', activityId: activity.id, sourceEventId: sourceId };
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return { status: 'duplicate', sourceEventId: sourceId };
    }
    throw error;
  }
}

/**
 * Starts the engagement-timeline consumer. Subscribes to the emails topic and
 * (for portal.engagement) the activities topic. Handlers are individually
 * fail-open so one bad event never stalls the stream.
 */
export async function startEngagementTimelineConsumer(prisma: CrmPrisma): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('crm-service.engagement-timeline');
  await consumer.subscribe([TOPICS.EMAILS, TOPICS.ACTIVITIES, TOPICS.CALLS, TOPICS.DEALS]);

  const handle = async (event: unknown): Promise<void> => {
    try {
      await projectEngagementTimelineEvent(prisma, event as EngagementEvent);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[engagement-timeline] projection failed (ignored)', err);
    }
  };

  // `call.scored` updates the row `call.logged` created, rather than adding one,
  // so it is registered by name rather than through the create-a-row list.
  consumer.on('call.scored', tenantBound(handle));

  for (const eventType of [
    ...EMAIL_TIMELINE_EVENTS,
    ...PORTAL_TIMELINE_EVENTS,
    ...CALL_TIMELINE_EVENTS,
    ...WHATSAPP_TIMELINE_EVENTS,
    ...DEAL_TIMELINE_EVENTS,
  ]) {
    consumer.on(eventType, tenantBound(handle));
  }

  await consumer.start();
  return consumer;
}
