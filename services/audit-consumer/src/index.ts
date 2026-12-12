import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import {
  checkDatabase,
  createService,
  globalErrorHandler,
  registerHealthRoutes,
  requireEnv,
  startService,
} from '@nexus/service-utils';
import { PrismaClient } from '../../../node_modules/.prisma/audit-consumer-client/index.js';
import { createTenantScopedClient } from '@nexus/service-utils';
import { startConsumerUnderDeadline } from './broker-startup.js';
import { AuditConsumer } from './consumer.js';
import { registerInternalOperationAuditRoutes } from './internal-operation-audit.routes.js';

startTracing({ serviceName: 'audit-consumer' });

const env = requireEnv(['AUDIT_DATABASE_URL']);
const port = Number(process.env.PORT ?? '3028');

const app = await createService({
  name: 'audit-consumer',
  port,
  jwtSecret: process.env.JWT_SECRET ?? 'audit-consumer-local-secret-min-32-chars',
  publicPrefixes: ['/api/v1/internal/audit'],
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000')
    .split(',')
    .map((s) => s.trim()),
});

app.setErrorHandler(globalErrorHandler);

const prismaHealth = new PrismaClient({
  datasources: {
    db: { url: env.AUDIT_DATABASE_URL },
  },
  log: ['error'],
});

/**
 * The client the routes read through.
 *
 * AuditLog carries a tenantId and a tenant_isolation policy, so read as the
 * application role with no tenant bound every query matches nothing and returns 0
 * rows without raising: the audit trail would look empty rather than unreachable.
 * The routes bind the caller's tenant around each read; the health probe keeps the
 * bare client, because it asks the database a question about the connection rather
 * than about a tenant.
 */
const prismaRoutes = createTenantScopedClient(prismaHealth as any) as unknown as PrismaClient;

const auditConsumer = new AuditConsumer('audit-consumer-group');

// The broker connect and the subscription both live in broker-startup.ts, where
// they are testable without a broker: the caller is released within a deadline
// even with nothing listening, and the subscription is registered when the
// broker does appear rather than being lost to a failed connect at boot.
const startup = await startConsumerUnderDeadline({
  connect: () => auditConsumer.connectBroker(),
  subscribeAndRun: () => auditConsumer.start({ connect: false }),
  log: app.log,
});

registerHealthRoutes(app, 'audit-consumer', [
  () => checkDatabase(prismaHealth),
  async () => startup.health(),
]);

app.addHook('onClose', async () => {
  startup.broker.stop();
  await auditConsumer.stop();
});

await startService(app, port, async () => {
  registerInternalOperationAuditRoutes(app, prismaRoutes);
});
