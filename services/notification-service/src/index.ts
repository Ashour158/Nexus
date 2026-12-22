import { acceptSchedule, startReminderWorker } from './services/reminder-schedule.js';
import { externalProvidersEnabled } from '@nexus/service-utils';
import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import rateLimit from '@fastify/rate-limit';
import {
  checkDatabase,
  createService,
  enterTenantScope,
  globalErrorHandler,
  registerHealthRoutes,
  startService,
} from '@nexus/service-utils';
import { PrismaClient } from '../../../node_modules/.prisma/notification-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createNotificationPrisma } from './prisma.js';
import { createEmailChannel } from './channels/email.channel.js';
import { createInAppChannel } from './channels/in-app.channel.js';
import { createSmsChannel } from './channels/sms.channel.js';
import { createPushChannel } from './channels/push.channel.js';
import { createWhatsAppChannel } from './channels/whatsapp.channel.js';
import { startDealConsumer } from './consumers/deal.consumer.js';
import { startActivityConsumer } from './consumers/activity.consumer.js';
import { startQuoteConsumer } from './consumers/quote.consumer.js';
import { startLeadConsumer } from './consumers/lead.consumer.js';
import { startNoteConsumer } from './consumers/note.consumer.js';
import { startApprovalConsumer } from './consumers/approval.consumer.js';
import { startSlaConsumer } from './consumers/sla.consumer.js';
import { startBlueprintConsumer } from './consumers/blueprint.consumer.js';
import { startNotificationRequestConsumer, startReminderStateConsumer } from './consumers/notification-request.consumer.js';
import { registerNotificationsRoutes } from './routes/notifications.routes.js';
import { registerPreferencesRoutes } from './routes/preferences.routes.js';
import { createPreferencesService } from './services/preferences.service.js';
import { createRemindersService, resolveReminderChannels } from './services/reminders.service.js';
import { registerRemindersRoutes } from './routes/reminders.routes.js';
import { registerWhatsAppWebhookRoutes } from './routes/whatsapp-webhook.routes.js';
import { registerGraphQL } from './graphql/index.js';
import { NexusProducer, startConsumerWithRetry } from '@nexus/kafka';

startTracing({ serviceName: 'notification-service' });
const prismaHealth = new PrismaClient({
  datasources: {
    db: {
      url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.NOTIFICATION_DATABASE_URL }),
    },
  },
});
// Already tenant-bound: createNotificationPrisma returns the scoped client, so
// every query runs in a transaction that binds app.current_tenant_id. Wrapping it
// again here would nest one transaction inside another for no gain.
const prisma = createNotificationPrisma();

const port = Number(process.env.PORT ?? 3003);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error(
    'JWT_SECRET must be set to at least 32 characters (Section 26).'
  );
}

const providersEnabled = externalProvidersEnabled();
const app = await createService({
  name: 'notification-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000')
    .split(',')
    .map((s) => s.trim()),
});
await app.register(rateLimit, {
  global: true,
  max: 300,
  timeWindow: '1 minute',
  errorResponseBuilder: (_req, context) => ({
    statusCode: 429,
    success: false,
    error: 'RATE_LIMIT_EXCEEDED',
    message: `Too many requests. Retry after ${context.after}.`,
  }),
});

// Capture raw request body for inbound WhatsApp webhook HMAC verification.
// Scoped to /api/v1/webhooks/* so normal JSON routes are unaffected.
app.addHook('preParsing', async (request, _reply, payload) => {
  if (!request.url.startsWith('/api/v1/webhooks/')) return payload;
  const chunks: Buffer[] = [];
  for await (const chunk of payload) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  (request as unknown as { rawBody?: Buffer }).rawBody = Buffer.concat(chunks);
  const { Readable } = await import('node:stream');
  return Readable.from(Buffer.concat(chunks));
});

/**
 * Bind the request's tenant for the tenant-bound client.
 *
 * This replaces the service-local AsyncLocalStorage that only the removed Prisma
 * extension read. Two sources, in this order, as before: `requestContext.tenantId`
 * (the verified JWT on an ordinary route, `x-tenant-id` under the service token on
 * an internal one) and `request.user.tenantId` as a fallback. A request with
 * neither binds nothing and the client refuses the query rather than running it
 * unscoped.
 */
app.addHook('preHandler', async (request) => {
  const ctx = (request as any).requestContext;
  const fromContext = ctx?.get?.('tenantId');
  const user = (request as any).user;
  const tenantId = typeof fromContext === 'string' && fromContext ? fromContext : user?.tenantId;
  if (typeof tenantId === 'string' && tenantId) {
    enterTenantScope({ tenantId, userId: user?.sub ?? ctx?.get?.('userId') });
  }
});

registerHealthRoutes(app, 'notification-service', [
  () => checkDatabase(prismaHealth),
]);

app.setErrorHandler(globalErrorHandler);

const email: ReturnType<typeof createEmailChannel> = providersEnabled
  ? createEmailChannel(app.log)
  : { isConfigured: () => false, send: async () => {} };
// SMS + push channels are fully env-gated. With no provider config they are
// guarded no-ops (see sms.channel.ts / push.channel.ts) and never throw, so
// existing email + in-app behaviour is unchanged.
const sms: ReturnType<typeof createSmsChannel> = providersEnabled
  ? createSmsChannel(app.log)
  : { isConfigured: () => false, send: async () => {} };
const push: ReturnType<typeof createPushChannel> = providersEnabled
  ? createPushChannel(app.log)
  : { isConfigured: () => false, send: async () => {} };
// WhatsApp channel — env-gated (Twilio WhatsApp or WhatsApp Cloud API). A
// guarded no-op when unconfigured; never throws.
const whatsapp: ReturnType<typeof createWhatsAppChannel> = providersEnabled
  ? createWhatsAppChannel(app.log)
  : { isConfigured: () => false, send: async () => {} };

// NOT-04: each channel factory already logs a WARN on startup when its provider
// creds are missing (see the *.channel.ts files). Additionally surface a
// per-channel `configured` boolean so a mis-provisioned prod is observable at a
// glance — a `false` means the channel is a silent no-op. Public: the path is
// under /health, so it skips JWT + rate-limiting like the other probes.
app.get('/health/channels', async () => ({
  service: 'notification-service',
  channels: {
    email: email.isConfigured(),
    sms: sms.isConfigured(),
    push: push.isConfigured(),
    whatsapp: whatsapp.isConfigured(),
  },
}));

// Kafka producer for real-time push via NOTIFICATIONS topic
let kafkaProducer: NexusProducer | undefined;
try {
  kafkaProducer = new NexusProducer('notification-service');
  await kafkaProducer.connect();
} catch (err) {
  app.log.warn({ err }, 'Kafka producer unavailable — real-time push disabled');
  kafkaProducer = undefined;
}

const inApp = createInAppChannel(prisma, kafkaProducer);

// Per-user notification preferences (NOT-11). Enforcement in the consumers is
// fail-open — a preference-lookup error never drops a notification.
const prefs = createPreferencesService(prisma);
const reminders = createRemindersService(prisma);
async function stagnantEnabled(tenantId: string, userId: string) {
  const policy = await reminders.getPolicy(tenantId, 'DEAL_STAGNANT');
  if (!policy?.enabled) return false;
  const overrides = await reminders.getCategoryPreferences(tenantId, userId);
  return resolveReminderChannels({
    policy, userGlobalPrefs: await prefs.getEffectivePreferences(tenantId, userId),
    userCategoryOverrides: overrides.DEAL_STAGNANT,
  }).includes('IN_APP');
}

/**
 * Resolves an owner's contact info from the auth-service. Best-effort; any
 * failure returns an empty object so the consumers fall back to in-app only.
 */
async function lookupOwner(
  tenantId: string,
  userId: string
): Promise<{ email?: string; name?: string; phone?: string; deviceToken?: string }> {
  const base = process.env.AUTH_SERVICE_URL ?? 'http://localhost:3010/api/v1';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const res = (await fetch(`${base}/users/${userId}`, {
      headers: {
        'x-internal-service': 'notification-service',
        'x-tenant-id': tenantId,
      },
      signal: controller.signal,
    }).finally(() => clearTimeout(timer))) as unknown as {
      ok: boolean;
      json: () => Promise<unknown>;
    };
    if (!res.ok) return {};
    const json = (await res.json()) as { data?: unknown };
    const body = (json.data ?? json) as {
      email?: string;
      firstName?: string;
      lastName?: string;
      phone?: string;
      phoneNumber?: string;
      deviceToken?: string;
      pushToken?: string;
    };
    return {
      email: body?.email,
      name: [body?.firstName, body?.lastName].filter(Boolean).join(' ') || undefined,
      phone: body?.phone ?? body?.phoneNumber,
      deviceToken: body?.deviceToken ?? body?.pushToken,
    };
  } catch {
    return {};
  }
}

// Independent retries keep a late topic from disabling unrelated notification streams.
const consumers = [
  startConsumerWithRetry({
    name: 'notification-deal', log: app.log,
    start: () => startDealConsumer({ stagnantEnabled, inApp, email, sms, push, whatsapp, prefs, lookupOwner, log: app.log }),
  }),
  startConsumerWithRetry({
    name: 'notification-activity', log: app.log,
    start: () => startActivityConsumer({ inApp, log: app.log }),
  }),
  startConsumerWithRetry({
    name: 'notification-quote', log: app.log,
    start: () => startQuoteConsumer({ inApp, email, sms, push, whatsapp, prefs, log: app.log }),
  }),
  startConsumerWithRetry({
    name: 'notification-note', log: app.log,
    start: () => startNoteConsumer({ inApp, log: app.log }),
  }),
  startConsumerWithRetry({
    name: 'notification-approval', log: app.log,
    start: () => startApprovalConsumer({ inApp, log: app.log }),
  }),
  startConsumerWithRetry({
    name: 'notification-sla', log: app.log,
    start: () => startSlaConsumer({ inApp, email, sms, push, whatsapp, prefs, lookupOwner, log: app.log }),
  }),
  startConsumerWithRetry({
    name: 'notification-blueprint', log: app.log,
    start: () => startBlueprintConsumer({ inApp, log: app.log }),
  }),
  startConsumerWithRetry({
    name: 'notification-notificationrequest', log: app.log,
    start: () => startNotificationRequestConsumer({ inApp, email, prefs, lookupOwner, log: app.log }),
  }),
  startConsumerWithRetry({
    name: 'notification-reminder-state', log: app.log,
    start: () => startReminderStateConsumer((tenantId, body) => acceptSchedule(prisma, tenantId, body)),
  }),
  startConsumerWithRetry({
    name: 'notification-lead', log: app.log,
    start: () => startLeadConsumer({ inApp, email, sms, push, whatsapp, prefs, lookupOwner, log: app.log }),
  }),
];

app.addHook('onClose', async () => {
  await Promise.all(consumers.map(async handle => (await handle).stop()));
  await kafkaProducer?.disconnect().catch(err => app.log.warn({ err }, 'Producer disconnect failed'));
  await prismaHealth.$disconnect();
});

await registerGraphQL(app, prisma);

// Automatic reminders use the in-app channel only until external delivery is approved.
const unavailable = async () => { throw new Error('External reminders are disabled'); };
const stopReminders = startReminderWorker({
  db: prisma, policies: reminders, prefs,
  dispatcher: { inApp, available: () => false, email: { send: unavailable },
    whatsapp: { send: unavailable }, sms: { send: unavailable } },
}, prismaHealth, app.log);
app.addHook('onClose', stopReminders);

await startService(app, port, async (a) => {
  await registerNotificationsRoutes(a, prisma);
  // Self-service per-channel notification preferences (NOT-11). Auth-only —
  // scoped to the caller's own tenant + user; no extra permission required.
  await registerPreferencesRoutes(a, prefs);
  // Configurable system-wide optional reminders (mail & messaging) + per-event preferences.
  await registerRemindersRoutes(a, reminders, prefs, {
    available: channel => ({ EMAIL: email, SMS: sms, WHATSAPP: whatsapp, PUSH: push } as Record<string, { isConfigured(): boolean }>)[channel]?.isConfigured() ?? false,
    inApp,
    email: { send: (to, subject, html) => email.send({ to, subject, html }) },
    whatsapp: { send: (to, body) => whatsapp.send({ to, body }) },
    sms: { send: (to, body) => sms.send({ to, body }) },
  });
  // Inbound WhatsApp webhook (public per createService's /api/v1/webhooks/*
  // JWT exemption; POST is HMAC-verified). Emits `whatsapp.received` on the
  // comms topic for downstream timeline correlation. Guarded + fail-open.
  await registerWhatsAppWebhookRoutes(a, kafkaProducer);
});