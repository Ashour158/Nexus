import { registerReferenceRepair } from '@nexus/service-utils';
import { registerSetupAudit } from '@nexus/service-utils';
import { startMergeConsumer } from './consumers/account-merge.js';
import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import {
  checkDatabase,
  createService,
  enterTenantScope,
  globalErrorHandler,
  optionalEnv,
  registerHealthRoutes,
  requireEnv,
  startService,
} from '@nexus/service-utils';
import rateLimit from '@fastify/rate-limit';
import { NexusProducer, startConsumerWithRetry } from '@nexus/kafka';
import { PrismaClient } from '../../../node_modules/.prisma/finance-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createFinancePrisma } from './prisma.js';
import { startMilestones } from './consumers/commercial-milestones.consumer.js';
import { startDeskAssets } from './workers/desk-assets.worker.js';
import { startSettlementWorker } from './workers/settlement.worker.js';
import { registerAllRoutes } from './routes/index.js';
import { registerGraphQL } from './graphql/index.js';
import { startAutoQuoteConsumer } from './consumers/auto-quote.consumer.js';
import { startGdprConsumer } from './consumers/gdpr.consumer.js';
import { startApprovalConsumer } from './consumers/approval.consumer.js';
import { startPaymentReceivedConsumer } from './consumers/payment-received.consumer.js';
import { startBillingInvoiceIssuerConsumer } from './consumers/billing-invoice-issuer.consumer.js';

startTracing({ serviceName: 'finance-service' });
const prismaHealth = new PrismaClient({
  datasources: {
    db: {
      url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10 }),
    },
  },
});
const prisma = createFinancePrisma();
const producer = new NexusProducer('finance-service');

const env = requireEnv(['DATABASE_URL', 'JWT_SECRET']);
const port = Number(optionalEnv('PORT', '3002'));
const jwtSecret = env.JWT_SECRET;

const app = await createService({
  name: 'finance-service',
  port,
  jwtSecret,
  corsOrigins: optionalEnv('CORS_ORIGINS', 'http://localhost:3000')
    .split(',')
    .map((s) => s.trim()),
});

registerSetupAudit(app, prisma);
registerReferenceRepair(app, 'finance-service', prisma);
registerHealthRoutes(app, 'finance-service', [() => checkDatabase(prismaHealth)]);

/**
 * Bind the request's tenant for the tenant-bound client. `createService` has
 * already verified the JWT and put the claims on `request.user`, so this reads a
 * verified tenant and never a header. Registered before every route and the
 * GraphQL subgraph below: a Fastify hook does not reach handlers registered
 * before it, so a hook added after them is a binding that never happens.
 *
 * A request with no verified user binds no scope, and its queries now refuse
 * instead of running unscoped.
 */
app.addHook('preHandler', async (request) => {
  const user = (request as unknown as { user?: { tenantId?: string; sub?: string } }).user;
  if (user?.tenantId) enterTenantScope({ tenantId: user.tenantId, userId: user.sub });
});

// The RFQ/quote lifecycle transition routes (send/review/ready/convert/approve…)
// are body-less POSTs whose handlers read only params + JWT. A client that sets
// Content-Type: application/json with an empty body makes Fastify's default JSON
// parser throw FST_ERR_CTP_EMPTY_JSON_BODY (400), breaking every such transition
// from the UI. Treat an empty/whitespace JSON body as `{}` so they succeed.
app.addContentTypeParser(
  'application/json',
  { parseAs: 'string' },
  (_req, body: string, done) => {
    const raw = typeof body === 'string' ? body.trim() : body;
    if (!raw) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw as string));
    } catch (err) {
      (err as { statusCode?: number }).statusCode = 400;
      done(err as Error, undefined);
    }
  }
);

app.setErrorHandler(globalErrorHandler);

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

try {
  await producer.connect();
  app.log.info('Kafka producer connected');
} catch (err) {
  app.log.warn({ err }, 'Kafka producer connect failed; continuing without event publishing');
}

const accountMerge = await startConsumerWithRetry({
  name:'Finance account merges', start:()=>startMergeConsumer(prisma), log:app.log,
});
app.addHook('onClose',async()=>accountMerge.stop());

const autoQuoteConsumer = await startConsumerWithRetry({
  name: 'Auto-quote consumer',
  start: () => startAutoQuoteConsumer(prisma, app.log, producer),
  log: app.log,
});

const gdprConsumer = await startConsumerWithRetry({
  name: 'GDPR consumer',
  start: () => startGdprConsumer(prisma),
  log: app.log,
});

const approvalConsumer = await startConsumerWithRetry({
  name: 'Approval consumer',
  start: () => startApprovalConsumer(prisma, app.log),
  log: app.log,
});

// billing's subscription invoice.created -> the AR invoice finance issues for that
// billing period, taxed by finance. Without it nothing sets externalInvoiceId and
// every payment.received parks as unapplied cash.
const billingInvoiceIssuerConsumer = await startConsumerWithRetry({
  name: 'Billing invoice issuer consumer',
  start: () => startBillingInvoiceIssuerConsumer(prisma, app.log),
  log: app.log,
});
// Money billing collected, recorded against finance's own invoices. Before this
// there was no reader for payment.received at all, so payments a customer made
// through Stripe were invisible in finance (docs/EVENTS.md carried it as an
// allowlisted gap).
const milestones = await startConsumerWithRetry({
  name: 'Commercial milestone consumer', start: () => startMilestones(prisma, producer), log: app.log,
});
const paymentReceivedConsumer = await startConsumerWithRetry({
  name: 'Payment received consumer',
  start: () => startPaymentReceivedConsumer(prisma, app.log, producer),
  log: app.log,
});

app.addHook('onClose', async () => {
  try { await producer.disconnect(); } catch { /* ignore */ }
  await milestones.stop();
  await autoQuoteConsumer.stop();
  await paymentReceivedConsumer.stop();
  await billingInvoiceIssuerConsumer.stop();
  await gdprConsumer.stop();
  await approvalConsumer.stop();
});

await registerAllRoutes(app, prisma, producer);
await registerGraphQL(app, prisma);
const stopDeskAssets = startDeskAssets(prisma, app.log);
const stopSettlement = startSettlementWorker(prisma, app.log, prismaHealth);
app.addHook('onClose', async () => { await stopDeskAssets(); await stopSettlement(); });

await startService(app, port, async () => {
  await prismaHealth.$disconnect();
});
