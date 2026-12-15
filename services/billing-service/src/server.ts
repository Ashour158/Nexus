import {
  createService,
  globalErrorHandler,
  registerHealthRoutes,
  requireEnv,
  optionalEnv,
  checkDatabase,
  setEntitlementResolver,
} from '@nexus/service-utils';
import { PrismaClient } from '../../../node_modules/.prisma/billing-client/index.js';
import { NexusProducer } from '@nexus/kafka';
import type { FastifyInstance } from 'fastify';
import { createBillingPrisma, createBillingRawClient } from './prisma.js';
import { registerAllBillingRoutes } from './routes/index.js';
import { startFinanceSubscriptionConsumer } from './consumers/finance-subscription.consumer.js';
import { startFinanceInvoiceConsumer } from './consumers/finance-invoice.consumer.js';
import { createLocalEntitlementResolver } from './lib/entitlements.js';
import { startSubscriptionPoller } from './lib/subscription.poller.js';
import { createTenantSweep } from './workers/subscription-sweep.js';

export async function buildServer(): Promise<{
  app: FastifyInstance;
  prismaHealth: PrismaClient;
}> {
  const prismaHealth = new PrismaClient({
    datasources: { db: { url: process.env.BILLING_DATABASE_URL } },
  });

  const producer = new NexusProducer('billing-service');
  const prisma = createBillingPrisma();
  const env = requireEnv(['BILLING_DATABASE_URL', 'JWT_SECRET']);
  const jwtSecret = env.JWT_SECRET;

  // Entitlement enforcement (COM-04): billing resolves its own tenants'
  // entitlements in-process (no HTTP self-call). Registering it as the process
  // default also lets any guard added here fall back to it automatically.
  const entitlementResolver = createLocalEntitlementResolver(prisma);
  setEntitlementResolver(entitlementResolver);

  const app = await createService({
    name: 'billing-service',
    port: Number(optionalEnv('PORT', '3011')),
    jwtSecret,
    corsOrigins: optionalEnv('CORS_ORIGINS', 'http://localhost:3000')
      .split(',')
      .map((s) => s.trim()),
  });

  registerHealthRoutes(app, 'billing-service', [() => checkDatabase(prismaHealth)]);
  app.setErrorHandler(globalErrorHandler);

  try {
    await producer.connect();
    app.log.info('Kafka producer connected');
  } catch (err) {
    app.log.warn({ err }, 'Kafka producer connect failed; continuing without event publishing');
  }

  // finance-service is the quote-to-cash system-of-record. Mirror its
  // `subscription.created` events into billing so billing/Stripe reflect the
  // SoR. Best-effort: if the consumer fails to start, billing keeps serving.
  let financeSubscriptionConsumer: Awaited<
    ReturnType<typeof startFinanceSubscriptionConsumer>
  > | null = null;
  try {
    financeSubscriptionConsumer = await startFinanceSubscriptionConsumer(prisma, app.log, producer);
    app.log.info('Finance subscription consumer started');
  } catch (err) {
    app.log.warn({ err }, 'Finance subscription consumer failed to start; continuing without SoR mirroring');
  }

  // finance's invoice.created: record which AR document belongs to this billing
  // invoice. The two are different documents with independent ids, so the link has
  // to be written rather than derived. Best-effort like the mirror above.
  let financeInvoiceConsumer: Awaited<ReturnType<typeof startFinanceInvoiceConsumer>> | null = null;
  try {
    financeInvoiceConsumer = await startFinanceInvoiceConsumer(prisma, app.log);
    app.log.info('Finance invoice link consumer started');
  } catch (err) {
    app.log.warn({ err }, 'Finance invoice link consumer failed to start; continuing');
  }

  // Subscription lifecycle poller (COM-05): renewals + dunning. Fail-safe —
  // a start failure must never break the service.
  let subscriptionPoller: ReturnType<typeof startSubscriptionPoller> | null = null;
  try {
    const sweepTenants = await createTenantSweep(app.log);
    subscriptionPoller = startSubscriptionPoller(prisma, producer, sweepTenants, { log: app.log });
    // The parenthetical is the point, as it is for the other four sweeps:
    // createTenantSweep has already connected as nexus_sweeper and asserted its
    // declared privilege, so this line means "connected and verified", not
    // "a timer was created". A plain started line cannot tell those apart, and
    // four lines that say it beside one that does not invites the wrong reading.
    app.log.info('Subscription renewal/dunning poller started (sweeper role verified)');
  } catch (err) {
    app.log.warn({ err }, 'Subscription poller failed to start; continuing without renewals/dunning');
  }

  app.addHook('onClose', async () => {
    try {
      subscriptionPoller?.stop();
    } catch {
      /* ignore */
    }
    try {
      await producer.disconnect();
    } catch {
      /* ignore */
    }
    try {
      await financeSubscriptionConsumer?.disconnect();
      await financeInvoiceConsumer?.disconnect();
    } catch {
      /* ignore */
    }
  });

  await registerAllBillingRoutes(app, prisma, producer, entitlementResolver, createBillingRawClient());

  return { app, prismaHealth };
}
