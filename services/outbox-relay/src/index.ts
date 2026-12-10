import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import {
  checkDatabase,
  checkKafka,
  createService,
  globalErrorHandler,
  registerHealthRoutes,
  EffectProbeRegistry,
  startService,
  connectWithDeadline,
} from '@nexus/service-utils';
import { getKafkaClient } from '@nexus/kafka';
import { PrismaClient } from '../../../node_modules/.prisma/outbox-relay-client/index.js';
import type { Producer } from 'kafkajs';
import { loadConfig, getServiceConfigs } from './config.js';
import { OutboxRelay } from './relay.js';
import { DLQReplay } from './dlq-replay.js';

startTracing({ serviceName: 'outbox-relay' });

const config = loadConfig();
const serviceConfigs = getServiceConfigs(config);

const port = Number(config.PORT);
const jwtSecret = config.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'outbox-relay',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000')
    .split(',')
    .map((s) => s.trim()),
});

app.setErrorHandler(globalErrorHandler);

const kafka = getKafkaClient();
const producer: Producer = kafka.producer({
  idempotent: true,
  transactionTimeout: 30_000,
  retry: { retries: 8, initialRetryTime: 100 },
});

/**
 * Connect under a deadline rather than before listening.
 *
 * Before this, a broker that was not up made `producer.connect()` throw before
 * `startService`, so the process never served: `restart: always` brought it back
 * to throw again, /health never answered, the compose healthcheck never passed,
 * `docker compose up -d --wait` failed and deploy.sh rolled back. On a first
 * deploy there is nothing to roll back to, so the deploy did not complete.
 *
 * With the deadline the service listens immediately and keeps retrying in the
 * background. The broker's real state goes on the health check below, so this
 * does not turn "no broker" into "healthy" — it turns "no broker" into a service
 * that is up, says so, and connects the moment the broker appears.
 */
const broker = await connectWithDeadline({
  connect: () => producer.connect(),
  deadlineMs: Number(process.env.KAFKA_CONNECT_DEADLINE_MS ?? 5_000),
  retryInitialDelayMs: Number(process.env.KAFKA_CONNECT_RETRY_INITIAL_MS ?? 500),
  retryMaxDelayMs: Number(process.env.KAFKA_CONNECT_RETRY_MAX_MS ?? 30_000),
  label: 'kafka producer',
  log: app.log,
});

const services = serviceConfigs.map((cfg) => ({
  name: cfg.name,
  prisma: new PrismaClient({
    datasources: {
      db: { url: cfg.dbUrl },
    },
    log: ['error'],
  }),
}));

const effectProbes = new EffectProbeRegistry('outbox-relay', {
  samplerMinIntervalMs: Math.max(config.POLL_INTERVAL_MS, 15_000),
});

for (const service of services) {
  effectProbes.registerEngine(service.name, async () => {
    const [outboxPendingCount, oldest] = await Promise.all([
      service.prisma.outboxMessage.count({ where: { status: 'PENDING' } }),
      service.prisma.outboxMessage.findFirst({
        where: { status: 'PENDING' },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
    ]);
    return { outboxPendingCount, outboxOldestPendingAt: oldest?.createdAt ?? null };
  });
}

const relay = new OutboxRelay({
  producer,
  services,
  log: app.log,
  pollIntervalMs: config.POLL_INTERVAL_MS,
  batchSize: config.BATCH_SIZE,
  maxRetries: config.MAX_RETRIES,
  dlqEnabled: config.DLQ_ENABLED === 'true',
  effectProbes,
  skipProducerConnect: true,
  isBrokerReady: () => broker.state === 'connected',
});

effectProbes.registerEngine('dlq', async () => {
  const topics = await dlqReplay.getStats();
  return { dlqDepth: topics.reduce((sum, topic) => sum + topic.depth, 0) };
});

const dlqReplay = new DLQReplay({
  kafka,
  producer,
  log: app.log,
  enabled: config.DLQ_REPLAY_ENABLED === 'true',
  batchSize: config.DLQ_REPLAY_BATCH_SIZE,
  intervalMs: config.DLQ_REPLAY_INTERVAL_MS,
});

registerHealthRoutes(app, 'outbox-relay', [
  // The broker's real state, not a bare checkKafka on a connection this process
  // may never have made. While the deadline is still retrying, /health says so
  // instead of probing a socket that is not there and reporting a timeout as the
  // only evidence.
  async () => {
    if (broker.state !== 'connected') {
      return {
        name: 'kafka',
        ok: false,
        message:
          broker.state === 'stopped'
            ? 'kafka producer stopped'
            : `kafka unreachable after ${broker.attempts} attempt(s); retrying in the background`,
      };
    }
    return checkKafka(kafka);
  },
  ...relay.getServiceConnections().map((svc) => async () => {
    const result = await checkDatabase(svc.prisma);
    return { ...result, name: `db-${svc.name}` };
  }),
], effectProbes);

app.addHook('onClose', async () => {
  await relay.stop();
  await dlqReplay.stop();
});

await relay.start();
await dlqReplay.start();

await startService(app, port, async () => {
  app.post('/admin/dlq/replay', async (request, reply) => {
    const body = request.body as { topic?: string; maxMessages?: number };

    if (!body.topic || typeof body.topic !== 'string') {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'BAD_REQUEST',
          message: 'topic is required and must be a string',
        },
      });
    }

    if (body.maxMessages !== undefined && typeof body.maxMessages !== 'number') {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'BAD_REQUEST',
          message: 'maxMessages must be a number',
        },
      });
    }

    try {
      const result = await dlqReplay.replayBatch(body.topic, body.maxMessages);
      return { success: true, data: result };
    } catch (err) {
      app.log.error({ err, topic: body.topic }, 'DLQ replay request failed');
      return reply.code(500).send({
        success: false,
        error: {
          code: 'REPLAY_FAILED',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  });

  app.get('/admin/dlq/stats', async (_request, reply) => {
    try {
      const stats = await dlqReplay.getStats();
      return { success: true, data: { topics: stats } };
    } catch (err) {
      app.log.error({ err }, 'DLQ stats request failed');
      return reply.code(500).send({
        success: false,
        error: {
          code: 'STATS_FAILED',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  });
});
