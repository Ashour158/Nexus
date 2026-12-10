import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import {
  checkDatabase,
  createService,
  globalErrorHandler,
  registerHealthRoutes,
  requireEnv,
  startService,
  connectWithDeadline,
} from '@nexus/service-utils';
import { PrismaClient } from '../../../node_modules/.prisma/audit-consumer-client/index.js';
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

const auditConsumer = new AuditConsumer('audit-consumer-group');

registerHealthRoutes(app, 'audit-consumer', [
  () => checkDatabase(prismaHealth),
  async () => {
    const running = auditConsumer.isRunning();
    return {
      name: 'kafka-consumer',
      ok: running && broker.state === 'connected',
      ...(running && broker.state !== 'connected'
        ? {
            message:
              broker.state === 'stopped'
                ? 'kafka consumer stopped'
                : `kafka unreachable after ${broker.attempts} attempt(s); retrying in the background`,
          }
        : {}),
    };
  },
]);

app.addHook('onClose', async () => {
  await auditConsumer.stop();
});

/**
 * Connect the consumer under a deadline rather than before listening.
 *
 * This was the last crash-loop site in the production profile: `start()` called
 * `consumer.connect()` before `startService`, so an unreachable broker threw,
 * `restart: always` restarted it, and it threw again. With the deadline the
 * service listens immediately, retries in the background, and reports the
 * broker's real state on /health instead of never answering at all.
 */
const broker = await connectWithDeadline({
  connect: () => auditConsumer.connectBroker(),
  deadlineMs: Number(process.env.KAFKA_CONNECT_DEADLINE_MS ?? 5_000),
  retryInitialDelayMs: Number(process.env.KAFKA_CONNECT_RETRY_INITIAL_MS ?? 500),
  retryMaxDelayMs: Number(process.env.KAFKA_CONNECT_RETRY_MAX_MS ?? 30_000),
  label: 'kafka consumer',
  log: app.log,
});

// Subscribe and run once the broker is up. Subscribing needs a connection, so
// this is driven by the connect rather than racing it: if the broker is already
// there, whenConnected() resolves immediately and this is the same order as
// before; if it is not, the service is listening and saying so while it waits,
// and the subscription happens the moment the broker appears.
void broker.whenConnected().then(async () => {
  try {
    await auditConsumer.start({ connect: false });
  } catch (err) {
    app.log.error({ err }, 'audit-consumer connected but could not subscribe');
  }
});

await startService(app, port, async () => {
  registerInternalOperationAuditRoutes(app, prismaHealth);
});
