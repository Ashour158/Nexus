import { registerReferenceRepair } from '@nexus/service-utils';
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
import { NexusProducer, startConsumerWithRetry } from '@nexus/kafka';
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

  registerReferenceRepair(app, 'billing-service', prisma);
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
  // SoR. Bounded exponential-backoff retry recovers from transient Kafka boot races.
  const financeSubscriptionConsumer = await startConsumerWithRetry({
    name: 'Finance subscription consumer',
    start: () => startFinanceSubscriptionConsumer(prisma, app.log, producer),
    log: app.log,
  });

  // finance's invoice.created: record which AR document belongs to this billing
  // invoice. The two are different documents with independent ids, so the link has
  // to be written rather than derived.
  const financeInvoiceConsumer = await startConsumerWithRetry({
    name: 'Finance invoice link consumer',
    start: () => startFinanceInvoiceConsumer(prisma, app.log),
    log: app.log,
  });

  // Subscription lifecycle poller (COM-05): renewals + dunning. Fail-safe —
  // a start failure must never break the service.
  let subscriptionPoller: ReturnType<typeof startSubscriptionPoller> | null = null;
  try {
    const sweepTenants = await createTenantSweep(app.log);
    subscriptionPoller = startSubscriptionPoller(prisma, producer, sweepTenants, { log: app.log });
    // No sweeper role is involved any more: the tenant list comes from
    // nexus_active_tenants('Subscription') on the application role, and every
    // read and write after it runs inside that tenant's scope. The line says
    // which mechanism is in play rather than borrowing the other sweeps'
    // wording, which would now be untrue here.
    app.log.info('Subscription renewal/dunning poller started (tenant walk via nexus_active_tenants)');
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
    await financeSubscriptionConsumer.stop();
    await financeInvoiceConsumer.stop();
  });

  await registerAllBillingRoutes(app, prisma, producer, entitlementResolver, createBillingRawClient());

  return { app, prismaHealth };
}
