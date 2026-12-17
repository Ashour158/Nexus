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
import { NexusProducer } from '@nexus/kafka';
import { PrismaClient } from '../../../node_modules/.prisma/finance-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createFinancePrisma } from './prisma.js';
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

let autoQuoteConsumer: Awaited<ReturnType<typeof startAutoQuoteConsumer>> | null = null;
try {
  autoQuoteConsumer = await startAutoQuoteConsumer(prisma, app.log, producer);
  app.log.info('Auto-quote consumer started');
} catch (err) {
  app.log.warn({ err }, 'Auto-quote consumer failed to start; continuing without auto-quoting');
}

const gdprConsumer = await startGdprConsumer(prisma).catch((err) => {
  app.log.warn({ err }, 'GDPR consumer failed to start; continuing');
  return null;
});

const approvalConsumer = await startApprovalConsumer(prisma, app.log).catch((err) => {
  app.log.warn({ err }, 'Approval consumer failed to start; continuing');
  return null;
});

// billing's subscription invoice.created -> the AR invoice finance issues for that
// billing period, taxed by finance. Without it nothing sets externalInvoiceId and
// every payment.received parks as unapplied cash.
const billingInvoiceIssuerConsumer = await startBillingInvoiceIssuerConsumer(prisma, app.log).catch((err) => {
  app.log.warn({ err }, 'Billing invoice issuer consumer failed to start; continuing');
  return null;
});
// Money billing collected, recorded against finance's own invoices. Before this
// there was no reader for payment.received at all, so payments a customer made
// through Stripe were invisible in finance (docs/EVENTS.md carried it as an
// allowlisted gap).
const paymentReceivedConsumer = await startPaymentReceivedConsumer(prisma, app.log, producer).catch((err) => {
  app.log.warn({ err }, 'Payment received consumer failed to start; continuing');
  return null;
});

app.addHook('onClose', async () => {
  try { await producer.disconnect(); } catch { /* ignore */ }
  try { await autoQuoteConsumer?.disconnect(); } catch { /* ignore */ }
  try { await paymentReceivedConsumer?.disconnect(); } catch { /* ignore */ }
  try { await billingInvoiceIssuerConsumer?.disconnect(); } catch { /* ignore */ }
  try { await gdprConsumer?.disconnect(); } catch { /* ignore */ }
  try { await approvalConsumer?.disconnect(); } catch { /* ignore */ }
});

await registerAllRoutes(app, prisma, producer);
await registerGraphQL(app, prisma);
const stopSettlement = startSettlementWorker(prisma, app.log, prismaHealth);
app.addHook('onClose', async () => { await stopSettlement(); });

await startService(app, port, async () => {
  await prismaHealth.$disconnect();
});
