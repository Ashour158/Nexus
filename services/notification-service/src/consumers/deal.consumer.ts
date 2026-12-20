import { NexusConsumer, TOPICS } from '@nexus/kafka';
import type { InAppChannel } from '../channels/in-app.channel.js';
import type { EmailChannel } from '../channels/email.channel.js';
import type { SmsChannel } from '../channels/sms.channel.js';
import type { PushChannel } from '../channels/push.channel.js';
import type { WhatsAppChannel } from '../channels/whatsapp.channel.js';
import { renderActionEmail } from '../channels/email.channel.js';
import type { PreferencesService } from '../services/preferences.service.js';
import { tenantBound } from './tenant-bound.js';

interface OwnerLookup {
  (
    tenantId: string,
    userId: string
  ): Promise<{ email?: string; name?: string; phone?: string; deviceToken?: string }>;
}

interface DealConsumerDeps {
  stagnantEnabled?: (tenantId: string, userId: string) => Promise<boolean>;
  inApp: InAppChannel;
  email: EmailChannel;
  sms: SmsChannel;
  push: PushChannel;
  whatsapp: WhatsAppChannel;
  prefs: PreferencesService;
  lookupOwner: OwnerLookup;
  log: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
}

/**
 * SMS + push + WhatsApp fan-out. Each channel is a guarded no-op when its
 * provider is unconfigured (see the *.channel.ts files) and is additionally
 * skipped here when the recipient has opted the channel out (NOT-11) or has no
 * phone / device token. Preference lookups are fail-open so a check error never
 * drops a send.
 *
 * RR-H5: a GENUINE delivery failure (network / non-2xx) throws out of the
 * channel and is deliberately NOT swallowed here — `Promise.all` re-raises it so
 * the NexusConsumer retries and, on exhaustion, DLQs the event. The idempotent
 * in-app write (RR-H4) makes that re-run safe. Only "not configured" / "opted
 * out" / "no address" are treated as clean no-ops.
 */
async function fanOutSmsPush(
  deps: Pick<DealConsumerDeps, 'sms' | 'push' | 'whatsapp' | 'prefs'>,
  recipient: { tenantId: string; userId: string; phone?: string; deviceToken?: string },
  msg: { title: string; body: string; actionUrl?: string }
): Promise<void> {
  const { tenantId, userId } = recipient;
  const [smsOn, pushOn, whatsappOn] = await Promise.all([
    deps.prefs.isChannelEnabled(tenantId, userId, 'SMS'),
    deps.prefs.isChannelEnabled(tenantId, userId, 'PUSH'),
    deps.prefs.isChannelEnabled(tenantId, userId, 'WHATSAPP'),
  ]);
  await Promise.all([
    recipient.phone && smsOn
      ? deps.sms.send({ to: recipient.phone, body: `${msg.title}: ${msg.body}` })
      : Promise.resolve(),
    recipient.deviceToken && pushOn
      ? deps.push.send({
          to: recipient.deviceToken,
          title: msg.title,
          body: msg.body,
          actionUrl: msg.actionUrl,
        })
      : Promise.resolve(),
    recipient.phone && whatsappOn && deps.whatsapp.isConfigured()
      ? deps.whatsapp.send({ to: recipient.phone, body: `${msg.title}: ${msg.body}` })
      : Promise.resolve(),
  ]);
}

/**
 * Guarded email send that first honours the recipient's EMAIL preference
 * (NOT-11). Fail-open via `isChannelEnabled`.
 */
async function sendEmailIfEnabled(
  deps: Pick<DealConsumerDeps, 'email' | 'prefs' | 'log'>,
  recipient: { tenantId: string; userId: string; email?: string },
  mail: { subject: string; heading: string; body: string; actionLabel: string; actionUrl: string }
): Promise<void> {
  if (!recipient.email) return;
  const enabled = await deps.prefs.isChannelEnabled(
    recipient.tenantId,
    recipient.userId,
    'EMAIL'
  );
  if (!enabled) return;
  await deps.email.send({
    to: recipient.email,
    subject: mail.subject,
    html: renderActionEmail({
      heading: mail.heading,
      body: mail.body,
      actionLabel: mail.actionLabel,
      actionUrl: mail.actionUrl,
    }),
  });
}

function firstNonEmptyId(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
  }
  return undefined;
}

/**
 * Whether the recipient has explicitly muted their in-app inbox.
 *
 * `isChannelEnabled` answers `true` for IN_APP unconditionally: the inbox is the
 * system of record, and every other deal handler must keep writing to it. That is
 * right for events that carry action for the recipient (won, lost, assigned,
 * rotten, at risk). `deal.created` carries none — it fires once per deal a tenant
 * creates, which makes it the noisiest event in the CRM — so this one event reads
 * the effective preference map instead, and a user who has explicitly turned
 * IN_APP off gets nothing at all rather than the same noise pushed at them by
 * email or SMS.
 *
 * Fail-open: a preference read error keeps the notification.
 */
async function inboxMuted(
  deps: Pick<DealConsumerDeps, 'prefs'>,
  tenantId: string,
  userId: string
): Promise<boolean> {
  try {
    const prefs = await deps.prefs.getEffectivePreferences(tenantId, userId);
    return prefs.IN_APP === false;
  } catch {
    return false;
  }
}

/**
 * Payload shape of `deal.created`. Two producers ship this one fact, and both
 * reach this consumer:
 *   - crm-service's typed envelope from deals.service (`dealId`, `id`, `name`,
 *     `ownerId`, `amount`, ...), and
 *   - the raw Deal row written through the outbox and relayed by outbox-relay
 *     (`id`, and no `dealId`) — the same duplicate publish that starts two
 *     workflow executions.
 * Read the deal id from either shape.
 */
interface DealCreatedPayload {
  dealId?: string;
  id?: string;
  ownerId?: string;
  name?: string;
  amount?: number | string;
  currency?: string;
}

/**
 * Payload shape of the `deal.rotten` event as emitted by crm-service's
 * rotten-deals poller (see services/crm-service/src/lib/rotten-deals.poller.ts).
 * `deal.rotten` is not part of the shared `NexusKafkaEvent` union, so we describe
 * its payload locally and read it defensively.
 */
interface DealRottenPayload {
  dealId?: string;
  ownerId?: string;
  accountId?: string;
  stageId?: string;
  idleDays?: number;
  rottenDays?: number;
  detectedAt?: string;
}

/**
 * Payload shape of the `deal.at_risk` event as emitted by crm-service's AI
 * at-risk detector (see services/crm-service/src/lib/ai/scoring.service.ts,
 * `detectAtRiskDeal`). Like `deal.rotten`, this event is not part of the shared
 * `NexusKafkaEvent` union, so we describe its payload locally and read it
 * defensively.
 */
interface DealAtRiskAnomaly {
  signal?: string;
  value?: number;
  z?: number;
  explanation?: string;
}

interface DealAtRiskPayload {
  dealId?: string;
  ownerId?: string;
  accountId?: string;
  stageId?: string;
  reasons?: string[];
  anomalies?: DealAtRiskAnomaly[];
  idleDays?: number;
  daysSinceLastActivity?: number;
  detectedAt?: string;
}

/**
 * Payload shape of the `deal.assigned` event emitted by crm-service's updateDeal
 * when a deal's owner changes (see services/crm-service/src/services/deals.service.ts).
 * Not part of the shared `NexusKafkaEvent` union, so we read it defensively.
 */
interface DealAssignedPayload {
  dealId?: string;
  newOwnerId?: string;
  previousOwnerId?: string | null;
  dealName?: string;
}

/**
 * Deal events → notifications. Handles deal.created (the owner learns the deal
 * exists — see the handler for why it, alone, honours an inbox mute),
 * deal.won / deal.lost / deal.stage_changed (with rotten-deal detection against
 * the CRM service), deal.rotten (emitted asynchronously by the crm-service
 * rotten-deals poller), deal.at_risk (emitted by the crm-service AI at-risk
 * detector) and deal.assigned (owner handoff — notifies the new owner, NOT-02).
 */
export async function startDealConsumer(deps: DealConsumerDeps): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('notification-service.deals');

  // `deal.created` → tell the owner the deal exists. Nothing notified anyone on
  // creation before this handler, so the most frequent thing that happens in the
  // CRM was the one thing the bell never showed.
  //
  // Idempotency is keyed on the business fact, not on the Kafka eventId: one
  // creation arrives as two events (direct publish + outbox copy) with different
  // eventIds and different payload shapes, so an eventId-derived key would notify
  // twice — the differing eventIds are exactly what made the two copies look
  // distinct. `deal.created:<dealId>:<recipient>` collapses both copies, and any
  // redelivery of either, into the one inbox row the user should see.
  consumer.on('deal.created', tenantBound('deal.created', async (event) => {
    if (event.type !== 'deal.created') return;
    const evt = event as { tenantId: string; eventId?: string; payload?: unknown };
    const payload = (evt.payload ?? {}) as DealCreatedPayload;
    const dealId = firstNonEmptyId(payload.dealId, payload.id);
    // No deal, or nobody to notify: ack and drop, like the other handlers guard
    // their required fields. A malformed event must never stall the loop.
    if (!dealId || !payload.ownerId) return;
    if (await inboxMuted(deps, evt.tenantId, payload.ownerId)) return;

    const dealLabel = payload.name ? `"${payload.name}"` : dealId;
    const amountPhrase =
      payload.amount === undefined || payload.amount === null
        ? ''
        : ` for ${payload.amount} ${payload.currency ?? 'USD'}`;
    const title = 'New deal created';
    const body = `Deal ${dealLabel} was created${amountPhrase}.`;
    const actionUrl = `/deals/${dealId}`;

    await deps.inApp.send({
      eventId: evt.eventId,
      dedupKey: `deal.created:${dealId}:${payload.ownerId}`,
      tenantId: evt.tenantId,
      userId: payload.ownerId,
      type: 'DEAL_CREATED',
      title,
      body,
      entityType: 'deal',
      entityId: dealId,
      actionUrl,
      metadata: {
        name: payload.name,
        amount: payload.amount,
        currency: payload.currency,
      },
    });
    const owner = await deps.lookupOwner(evt.tenantId, payload.ownerId);
    await sendEmailIfEnabled(
      deps,
      { tenantId: evt.tenantId, userId: payload.ownerId, email: owner.email },
      { subject: title, heading: title, body, actionLabel: 'View deal', actionUrl }
    );
    await fanOutSmsPush(
      deps,
      { tenantId: evt.tenantId, userId: payload.ownerId, ...owner },
      { title, body, actionUrl }
    );
  }));

  // `deal.assigned` → notify the NEW owner they now own the deal (NOT-02). Guard on
  // required fields so a malformed event can never throw and stall the loop. The
  // NexusConsumer dedupes by eventId so a reassignment is announced once.
  consumer.on('deal.assigned', tenantBound('deal.assigned', async (event) => {
    const evt = event as { tenantId: string; eventId?: string; payload?: unknown };
    const payload = (evt.payload ?? {}) as DealAssignedPayload;
    if (!payload.dealId || !payload.newOwnerId) return;
    const dealLabel = payload.dealName ? `"${payload.dealName}"` : payload.dealId;
    const title = 'Deal assigned to you';
    const body = `You are now the owner of deal ${dealLabel}.`;
    const actionUrl = `/deals/${payload.dealId}`;
    await deps.inApp.send({
      eventId: evt.eventId,
      tenantId: evt.tenantId,
      userId: payload.newOwnerId,
      type: 'DEAL_ASSIGNED',
      title,
      body,
      entityType: 'deal',
      entityId: payload.dealId,
      actionUrl,
      metadata: {
        dealName: payload.dealName,
        previousOwnerId: payload.previousOwnerId ?? undefined,
      },
    });
    const owner = await deps.lookupOwner(evt.tenantId, payload.newOwnerId);
    await sendEmailIfEnabled(
      deps,
      { tenantId: evt.tenantId, userId: payload.newOwnerId, email: owner.email },
      { subject: title, heading: title, body, actionLabel: 'View deal', actionUrl }
    );
    await fanOutSmsPush(
      deps,
      { tenantId: evt.tenantId, userId: payload.newOwnerId, ...owner },
      { title, body, actionUrl }
    );
  }));

  consumer.on('deal.won', tenantBound('deal.won', async (event) => {
    if (event.type !== 'deal.won') return;
    const { payload } = event;
    const owner = await deps.lookupOwner(event.tenantId, payload.ownerId);
    const title = '🎉 Deal won';
    const body = `Congrats! You closed deal ${payload.dealId} for ${payload.amount} ${payload.currency ?? 'USD'}.`;
    await deps.inApp.send({
      eventId: event.eventId,
      tenantId: event.tenantId,
      userId: payload.ownerId,
      type: 'deal.won',
      title,
      body,
      entityType: 'Deal',
      entityId: payload.dealId,
      actionUrl: `/deals/${payload.dealId}`,
      metadata: { amount: payload.amount, currency: payload.currency },
    });
    await sendEmailIfEnabled(
      deps,
      { tenantId: event.tenantId, userId: payload.ownerId, email: owner.email },
      { subject: title, heading: title, body, actionLabel: 'View deal', actionUrl: `/deals/${payload.dealId}` }
    );
    await fanOutSmsPush(
      deps,
      { tenantId: event.tenantId, userId: payload.ownerId, ...owner },
      { title, body, actionUrl: `/deals/${payload.dealId}` }
    );
  }));

  consumer.on('deal.lost', tenantBound('deal.lost', async (event) => {
    if (event.type !== 'deal.lost') return;
    const { payload } = event;
    const title = 'Deal lost';
    const body = `Deal ${payload.dealId} was marked lost${payload.reason ? ` (${payload.reason})` : ''}.`;
    await deps.inApp.send({
      eventId: event.eventId,
      tenantId: event.tenantId,
      userId: payload.ownerId,
      type: 'deal.lost',
      title,
      body,
      entityType: 'Deal',
      entityId: payload.dealId,
      actionUrl: `/deals/${payload.dealId}`,
    });
    const owner = await deps.lookupOwner(event.tenantId, payload.ownerId);
    await sendEmailIfEnabled(
      deps,
      { tenantId: event.tenantId, userId: payload.ownerId, email: owner.email },
      { subject: title, heading: title, body, actionLabel: 'View deal', actionUrl: `/deals/${payload.dealId}` }
    );
    await fanOutSmsPush(
      deps,
      { tenantId: event.tenantId, userId: payload.ownerId, ...owner },
      { title, body, actionUrl: `/deals/${payload.dealId}` }
    );
  }));

  consumer.on('deal.stage_changed', tenantBound('deal.stage_changed', async (event) => {
    if (event.type !== 'deal.stage_changed') return;
    const { payload } = event;
    // Architectural fix: rotten-deal data must travel in the event payload.
    // Services must NOT make synchronous HTTP calls inside consumers — it creates
    // temporal coupling and failure cascades.
    const rottenDays = payload.rottenDays;
    const stageChangedAt = payload.stageChangedAt
      ? new Date(payload.stageChangedAt).getTime()
      : null;
    if (rottenDays && stageChangedAt) {
      const daysInStage = Math.floor(
        (Date.now() - stageChangedAt) / (1000 * 60 * 60 * 24)
      );
      if (daysInStage > rottenDays) {
        if (deps.stagnantEnabled && !await deps.stagnantEnabled(event.tenantId, payload.ownerId)) return;
        const title = '⏰ Deal is stalling';
        const body = `Deal ${payload.dealId} has been in stage for ${daysInStage} days (limit ${rottenDays}). Time to nudge it.`;
        await deps.inApp.send({
          eventId: event.eventId,
          tenantId: event.tenantId,
          userId: payload.ownerId,
          type: 'deal.rotten',
          title,
          body,
          entityType: 'Deal',
          entityId: payload.dealId,
          actionUrl: `/deals/${payload.dealId}`,
          metadata: { daysInStage, rottenDays },
        });
        const owner = await deps.lookupOwner(event.tenantId, payload.ownerId);
        await fanOutSmsPush(
          deps,
          { tenantId: event.tenantId, userId: payload.ownerId, ...owner },
          { title, body, actionUrl: `/deals/${payload.dealId}` }
        );
      }
    }
  }));

  // `deal.rotten` is published once per rotten-crossing by the crm-service
  // rotten-deals poller. The NexusConsumer already dedupes by eventId, so this
  // won't spam on every poll; we additionally guard on required fields so a
  // malformed event can never throw and stall the loop.
  consumer.on('deal.rotten', tenantBound('deal.rotten', async (event) => {
    // `deal.rotten` is not in the shared NexusKafkaEvent union, so we read the
    // event shape generically. The handler is only dispatched for this type.
    const evt = event as { tenantId: string; eventId?: string; payload?: unknown };
    const payload = (evt.payload ?? {}) as DealRottenPayload;
    if (!payload.dealId || !payload.ownerId) return;
    if (deps.stagnantEnabled && !await deps.stagnantEnabled(evt.tenantId, payload.ownerId)) return;
    const idleDays = payload.idleDays;
    const rottenDays = payload.rottenDays;
    const idlePhrase =
      typeof idleDays === 'number'
        ? `has been idle for ${idleDays} day${idleDays === 1 ? '' : 's'}`
        : 'has gone stale';
    const limitPhrase =
      typeof rottenDays === 'number' ? ` (threshold ${rottenDays} days)` : '';
    const title = '⏰ Deal has gone rotten';
    const body = `Deal ${payload.dealId} ${idlePhrase}${limitPhrase}. Time to follow up.`;
    await deps.inApp.send({
      eventId: evt.eventId,
      tenantId: evt.tenantId,
      userId: payload.ownerId,
      type: 'DEAL_ROTTEN',
      title,
      body,
      entityType: 'deal',
      entityId: payload.dealId,
      actionUrl: `/deals/${payload.dealId}`,
      metadata: {
        idleDays,
        rottenDays,
        stageId: payload.stageId,
        accountId: payload.accountId,
        detectedAt: payload.detectedAt,
      },
    });
    const owner = await deps.lookupOwner(evt.tenantId, payload.ownerId);
    await sendEmailIfEnabled(
      deps,
      { tenantId: evt.tenantId, userId: payload.ownerId, email: owner.email },
      { subject: title, heading: title, body, actionLabel: 'View deal', actionUrl: `/deals/${payload.dealId}` }
    );
    await fanOutSmsPush(
      deps,
      { tenantId: evt.tenantId, userId: payload.ownerId, ...owner },
      { title, body, actionUrl: `/deals/${payload.dealId}` }
    );
  }));

  // `deal.at_risk` is published by the crm-service AI at-risk detector
  // (scoring.service.ts `detectAtRiskDeal`) whenever a deal trips a threshold
  // rule or a cohort anomaly. Without this handler the whole AI at-risk feature
  // is a silent no-op. The NexusConsumer dedupes by eventId, and we guard on
  // required fields so a malformed event can never throw and stall the loop.
  consumer.on('deal.at_risk', tenantBound('deal.at_risk', async (event) => {
    // `deal.at_risk` is not in the shared NexusKafkaEvent union, so we read the
    // event shape generically. The handler is only dispatched for this type.
    const evt = event as { tenantId: string; eventId?: string; payload?: unknown };
    const payload = (evt.payload ?? {}) as DealAtRiskPayload;
    if (!payload.dealId || !payload.ownerId) return;
    const reasons = Array.isArray(payload.reasons) ? payload.reasons : [];
    const anomalies = Array.isArray(payload.anomalies) ? payload.anomalies : [];
    // Prefer the human-readable threshold reasons; fall back to anomaly
    // explanations; finally a generic phrase so the body is never empty.
    const why =
      reasons.length > 0
        ? reasons.join(' ')
        : anomalies
            .map((a) => a.explanation)
            .filter((e): e is string => typeof e === 'string' && e.length > 0)
            .join(' ') || 'It is showing warning signs and needs attention.';
    const title = '⚠️ Deal at risk';
    const body = `Deal ${payload.dealId} is at risk. ${why}`;
    await deps.inApp.send({
      eventId: evt.eventId,
      tenantId: evt.tenantId,
      userId: payload.ownerId,
      type: 'DEAL_AT_RISK',
      title,
      body,
      entityType: 'deal',
      entityId: payload.dealId,
      actionUrl: `/deals/${payload.dealId}`,
      metadata: {
        reasons,
        anomalies,
        idleDays: payload.idleDays,
        daysSinceLastActivity: payload.daysSinceLastActivity,
        stageId: payload.stageId,
        accountId: payload.accountId,
        detectedAt: payload.detectedAt,
      },
    });
    const owner = await deps.lookupOwner(evt.tenantId, payload.ownerId);
    await sendEmailIfEnabled(
      deps,
      { tenantId: evt.tenantId, userId: payload.ownerId, email: owner.email },
      { subject: title, heading: title, body, actionLabel: 'View deal', actionUrl: `/deals/${payload.dealId}` }
    );
    await fanOutSmsPush(
      deps,
      { tenantId: evt.tenantId, userId: payload.ownerId, ...owner },
      { title, body, actionUrl: `/deals/${payload.dealId}` }
    );
  }));

  await consumer.subscribe([TOPICS.DEALS]);
  await consumer.start();
  return consumer;
}
