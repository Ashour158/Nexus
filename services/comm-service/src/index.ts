import { registerSetupAudit } from '@nexus/service-utils';
import { externalProvidersEnabled } from '@nexus/service-utils';
import { registerQuoteDelivery } from './services/quote-delivery.js';
import { startCampaignConsumer } from './consumers/campaign.consumer.js';
import { registerInboundSmsRoutes } from './routes/inbound-sms.routes.js';
import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import rateLimit from '@fastify/rate-limit';
import {
  checkDatabase,
  createService,
  globalErrorHandler,
  registerHealthRoutes,
  startService,
  tenantScopeMiddleware,
} from '@nexus/service-utils';
import { PrismaClient } from '../../../node_modules/.prisma/comm-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createCommPrisma, getScopedPrisma } from './prisma.js';
import { createSmtpChannel } from './channels/smtp.channel.js';
import { createSmsChannel } from './channels/sms.channel.js';
import { createTemplatesService } from './services/templates.service.js';
import { createOutboxService } from './services/outbox.service.js';
import { createSequencesService } from './services/sequences.service.js';
import { registerTemplatesRoutes } from './routes/templates.routes.js';
import { registerSequencesRoutes } from './routes/sequences.routes.js';
import { registerOutboxRoutes } from './routes/outbox.routes.js';
import { createMailAccountsService } from './services/mail-accounts.service.js';
import { registerMailAccountsRoutes } from './routes/mail-accounts.routes.js';
import { createFieldCryptoFromEnv } from './lib/field-crypto.js';
import { registerWebhookRoutes } from './routes/webhook.routes.js';
import { registerInternalOutboxRoutes } from './routes/internal-outbox.routes.js';
import { createWhatsAppChannel } from './channels/whatsapp.channel.js';
import { registerWhatsAppOutboundRoutes } from './routes/whatsapp-outbound.routes.js';
import { createTelephonyChannel } from './channels/telephony.channel.js';
import { registerTelephonyRoutes } from './routes/telephony.routes.js';
import { registerCallIntelligenceRoutes } from './routes/call-intelligence.routes.js';
import { createTranscriptionProvider } from './telephony/transcription.js';
import { NexusProducer, TOPICS } from '@nexus/kafka';
import { registerGraphQL } from './graphql/index.js';
import { startTriggerConsumer } from './consumers/trigger.consumer.js';
import { startGdprConsumer } from './consumers/gdpr.consumer.js';
import { startSequencePoller } from './lib/sequence.poller.js';
import { startOutboxPoller } from './lib/outbox.poller.js';

startTracing({ serviceName: 'comm-service' });
const prismaHealth = new PrismaClient({
  datasources: {
    db: {
      url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10, databaseUrl: process.env.COMM_DATABASE_URL }),
    },
  },
});
const prisma = createCommPrisma();
// The tenant-scoped client the two public webhooks use. With row-level policies on,
// the plain client is not an escape from them: it is the same app role, so a query
// without a tenant binding matches nothing. See prisma/migrations.
const scopedPrisma = getScopedPrisma();

const port = Number(process.env.PORT ?? 3009);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const providersEnabled = externalProvidersEnabled();
const app = await createService({
  name: 'comm-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000,http://localhost:3100')
    .split(',')
    .map((s) => s.trim()),
});
await app.register(rateLimit, {
  global: true,
  max: 300,
  timeWindow: '1 minute',
  errorResponseBuilder: (_req, context) => ({
    success: false,
    error: 'RATE_LIMIT_EXCEEDED',
    message: `Too many requests. Retry after ${context.after}.`,
  }),
});

// Bind every authenticated request to its tenant for the DB session.
//
// This was one of two hooks: the other fed the app-level Prisma extension's
// AsyncLocalStorage, and it is gone with the extension. `tenantScopeMiddleware`
// is the seeder the scoped client reads, and it was already here, so a second
// mechanism was never doing anything the first did not.
app.addHook('preHandler', tenantScopeMiddleware());

// Raw body for the Meta delivery-status webhook: x-hub-signature-256 is an HMAC over
// the exact bytes Meta sent, so it has to be verified against the raw payload rather
// than a re-serialisation of the parsed body.
app.addHook('preParsing', async (request, _reply, payload) => {
  if (!request.url.startsWith('/api/v1/whatsapp/webhook/status')) return;
  const chunks: Buffer[] = [];
  payload.on('data', (chunk: Buffer) => chunks.push(chunk));
  payload.on('end', () => {
    (request as any).rawBody = Buffer.concat(chunks);
  });
});

registerSetupAudit(app, scopedPrisma);
registerHealthRoutes(app, 'comm-service', [() => checkDatabase(prismaHealth)]);
app.setErrorHandler(globalErrorHandler);

const smtp = createSmtpChannel(app.log);
const sms = createSmsChannel(app.log);
const whatsapp = createWhatsAppChannel(app.log);
const telephony = createTelephonyChannel(app.log);

// CTI telephony event producer. Fail-open: if Kafka is unavailable the webhook
// still updates the call record; only downstream timeline projection is skipped.
let telephonyProducer: NexusProducer | null = new NexusProducer('comm-service');
try {
  await telephonyProducer.connect();
  app.log.info('comm-service telephony event producer connected');
} catch (err) {
  app.log.warn({ err }, 'Telephony event producer connect failed; call.logged events disabled');
  telephonyProducer = null;
}
const templates = createTemplatesService(prisma);
// Per-user mail-provider accounts: AES-256-GCM field crypto (platform master
// key) protects stored SMTP passwords / OAuth tokens.
const fieldCrypto = createFieldCryptoFromEnv();
const mailAccounts = createMailAccountsService(prisma, fieldCrypto);
const outbox = createOutboxService(
  prisma,
  smtp,
  sms,
  telephonyProducer ?? undefined,
  // Send path: resolve a per-user account transport when a message carries a
  // mailAccountId; falls back to system SMTP otherwise.
  (tenantId, mailAccountId) => mailAccounts.getSendChannel(tenantId, mailAccountId)
);
const sequences = createSequencesService(prisma, smtp, templates);

let triggerConsumer: Awaited<ReturnType<typeof startTriggerConsumer>> | null = null;
try {
  if (providersEnabled) triggerConsumer = await startTriggerConsumer({ prisma, outbox, templates, smtp, log: app.log });
} catch (err) {
  app.log.warn({ err }, 'Kafka consumer start failed; HTTP-only mode');
}

const campaignConsumer = !providersEnabled ? null : await startCampaignConsumer(prisma).catch(err => {
  app.log.error({ err }, 'Campaign delivery unavailable. Restore Kafka and restart the consumer.');
  return null;
});
const gdprConsumer = await startGdprConsumer(prisma).catch((err) => {
  app.log.warn({ err }, 'GDPR consumer start failed; continuing');
  return null;
});

// Sequence-step poller: advances enrolled contacts through due steps on schedule.
// Fail-open — a start failure must never break the service.
let sequencePoller: Awaited<ReturnType<typeof startSequencePoller>> | null = null;
if (!providersEnabled) {
  app.log.info('comm-service sequence poller disabled by provider policy');
} else try {
  sequencePoller = await startSequencePoller(sequences, app.log);
  app.log.info('comm-service sequence poller running');
} catch (err) {
  app.log.warn({ err }, 'Sequence poller start failed; continuing');
}

// Outbox processor poller: flushes QUEUED CommOutbox rows via SMTP/SMS on
// schedule so queued emails send without a manual trigger. Fail-open — a start
// failure must never break the service.
let outboxPoller: Awaited<ReturnType<typeof startOutboxPoller>> | null = null;
if (providersEnabled) try {
  outboxPoller = await startOutboxPoller(outbox, app.log);
  app.log.info('comm-service outbox poller running');
} catch (err) {
  app.log.warn({ err }, 'Outbox poller start failed; continuing');
}

app.addHook('onClose', async () => {
  try {
    sequencePoller?.stop();
  } catch { /* ignore */ }
  try {
    outboxPoller?.stop();
  } catch { /* ignore */ }
  try {
    await triggerConsumer?.disconnect();
  } catch { /* ignore */ }
  try {
    await campaignConsumer?.disconnect();
    await gdprConsumer?.disconnect();
  } catch { /* ignore */ }
  try {
    await telephonyProducer?.disconnect();
  } catch { /* ignore */ }
  try {
    await prismaHealth.$disconnect();
  } catch { /* ignore */ }
});

await registerGraphQL(app, prisma);

await startService(app, port, async (a) => {
  await registerTemplatesRoutes(a, templates);
  await registerSequencesRoutes(a, sequences);
  await registerOutboxRoutes(a, outbox);
  registerQuoteDelivery(a, { prisma, outbox, templates, log: app.log },
    !providersEnabled ? 'DISABLED' : triggerConsumer ? 'PENDING' : 'UNAVAILABLE');
  await registerMailAccountsRoutes(a, mailAccounts);
  await registerWebhookRoutes(a, outbox, scopedPrisma, prisma);
  await registerInternalOutboxRoutes(a, outbox);
  await registerInboundSmsRoutes(a);
  await registerWhatsAppOutboundRoutes(a, scopedPrisma, prisma, whatsapp, telephonyProducer);
  await registerTelephonyRoutes(a, prisma, telephony, telephonyProducer);

  // Recording metadata, transcription and scoring for a logged call. The
  // transcription provider defaults to the stub, so the path is exercisable
  // without a vendor account.
  await registerCallIntelligenceRoutes(app, prisma, {
    transcription: createTranscriptionProvider(process.env),
    publish: async (event) => {
      if (!telephonyProducer) return;
      // A literal type, so the event-contract check can see what is published.
      await telephonyProducer.publish(TOPICS.CALLS, {
        type: 'call.scored',
        tenantId: event.tenantId,
        payload: event.payload,
      });
    },
  });
});
