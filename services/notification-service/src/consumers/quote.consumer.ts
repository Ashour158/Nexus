import { callInternalService } from '@nexus/service-utils';
import { NexusConsumer, TOPICS } from '@nexus/kafka';
import type { InAppChannel } from '../channels/in-app.channel.js';
import type { EmailChannel } from '../channels/email.channel.js';
import type { SmsChannel } from '../channels/sms.channel.js';
import type { PushChannel } from '../channels/push.channel.js';
import type { WhatsAppChannel } from '../channels/whatsapp.channel.js';
import { renderActionEmail } from '../channels/email.channel.js';
import type { PreferencesService } from '../services/preferences.service.js';
import { tenantBound } from './tenant-bound.js';

interface QuoteConsumerDeps {
  inApp: InAppChannel;
  email: EmailChannel;
  sms: SmsChannel;
  push: PushChannel;
  whatsapp: WhatsAppChannel;
  prefs: PreferencesService;
  log: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
}

/**
 * SMS + push + WhatsApp fan-out. Each channel is a guarded no-op when its
 * provider is unconfigured and is additionally skipped here when the recipient
 * has opted the channel out (NOT-11) or has no phone / device token. Preference
 * lookups are fail-open so a check error never drops a send.
 *
 * RR-H5: a GENUINE delivery failure (network / non-2xx) throws out of the channel
 * and is deliberately NOT swallowed — `Promise.all` re-raises it so the
 * NexusConsumer retries and, on exhaustion, DLQs the event. The idempotent in-app
 * write (RR-H4) makes that re-run safe.
 */
async function fanOutSmsPush(
  deps: Pick<QuoteConsumerDeps, 'sms' | 'push' | 'whatsapp' | 'prefs'>,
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

function label(payload: object) {
  const number = (payload as { quoteNumber?: unknown }).quoteNumber;
  return typeof number === 'string' && number.trim() ? 'Quote ' + number.trim() : 'Quote';
}

async function resolveDealOwner(tenantId: string, dealId: string) {
  const { data: info } = await callInternalService<{
    data?: { ownerId?: string; email?: string; phone?: string; deviceToken?: string };
  }>({
    service: 'crm-service', baseUrl: (process.env.CRM_SERVICE_URL ?? 'http://localhost:3001').replace(/\/api\/v1\/?$/, ''),
    path: '/api/v1/internal/deals/' + encodeURIComponent(dealId) + '/owner',
    method: 'GET', tenantId, timeoutMs: 5000,
  });
  // A transient owner lookup failure must retry instead of acknowledging a lost notification.
  if (!info?.ownerId) throw new Error('Deal owner unavailable');
  return { ...info, ownerId: info.ownerId };
}

/**
 * Quote lifecycle → sales-owner notifications.
 */
export async function startQuoteConsumer(
  deps: QuoteConsumerDeps
): Promise<NexusConsumer> {
  const consumer = new NexusConsumer('notification-service.quotes');

  consumer.on('quote.sent', tenantBound('quote.sent', async (event) => {
    if (event.type !== 'quote.sent') return;
    const info = await resolveDealOwner(event.tenantId, event.payload.dealId);
    const title = 'Quote sent';
    const body = `${label(event.payload)} was sent to the customer (${event.payload.recipientEmail ?? 'no email'}).`;
    await deps.inApp.send({
      eventId: event.eventId,
      tenantId: event.tenantId,
      userId: info.ownerId,
      type: 'quote.sent',
      title,
      body,
      entityType: 'Quote',
      entityId: event.payload.quoteId,
      actionUrl: `/quotes/${event.payload.quoteId}`,
    });
  }));

  consumer.on('quote.accepted', tenantBound('quote.accepted', async (event) => {
    if (event.type !== 'quote.accepted') return;
    const info = await resolveDealOwner(event.tenantId, event.payload.dealId);
    const title = '✅ Quote accepted';
    const body = `${label(event.payload)} was accepted for ${event.payload.total} ${event.payload.currency}.`;
    await deps.inApp.send({
      eventId: event.eventId,
      tenantId: event.tenantId,
      userId: info.ownerId,
      type: 'quote.accepted',
      title,
      body,
      entityType: 'Quote',
      entityId: event.payload.quoteId,
      actionUrl: `/quotes/${event.payload.quoteId}`,
    });
    if (
      info.email &&
      (await deps.prefs.isChannelEnabled(event.tenantId, info.ownerId, 'EMAIL'))
    ) {
      await deps.email.send({
        to: info.email,
        subject: title,
        html: renderActionEmail({
          heading: title,
          body,
          actionLabel: 'View quote',
          actionUrl: `/quotes/${event.payload.quoteId}`,
        }),
      });
    }
    await fanOutSmsPush(
      deps,
      { tenantId: event.tenantId, userId: info.ownerId, phone: info.phone, deviceToken: info.deviceToken },
      { title, body, actionUrl: `/quotes/${event.payload.quoteId}` }
    );
  }));

  consumer.on('quote.rejected', tenantBound('quote.rejected', async (event) => {
    if (event.type !== 'quote.rejected') return;
    const info = await resolveDealOwner(event.tenantId, event.payload.dealId);
    const title = 'Quote rejected';
    const body = `${label(event.payload)} was declined. ${event.payload.reason}`;
    await deps.inApp.send({
      eventId: event.eventId,
      tenantId: event.tenantId,
      userId: info.ownerId,
      type: 'quote.rejected',
      title,
      body,
      entityType: 'Quote',
      entityId: event.payload.quoteId,
      actionUrl: `/quotes/${event.payload.quoteId}`,
    });
  }));

  await consumer.subscribe([TOPICS.QUOTES]);
  await consumer.start();
  return consumer;
}
