import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';
import {
  createService,
  startService,
  registerHealthRoutes,
  checkDatabase,
  tenantScopeMiddleware,
} from '@nexus/service-utils';
import { NexusProducer } from '@nexus/kafka';
import { getPrisma, getScopedPrisma } from './prisma.js';
import { registerWhatsAppRoutes } from './routes/whatsapp.routes.js';
import { registerTelegramRoutes } from './routes/telegram.routes.js';
import { registerChatRoutes } from './routes/chat.routes.js';
import { registerConversationsRoutes } from './routes/conversations.routes.js';
import { registerAgentsRoutes } from './routes/agents.routes.js';
import { registerGraphQL } from './graphql/index.js';

startTracing({ serviceName: 'chatbot-service' });
const port = parseInt(process.env.PORT ?? '3017', 10);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to at least 32 characters.');
}

const app = await createService({
  name: 'chatbot-service',
  port,
  jwtSecret,
  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
  // Public website live-chat widget: /api/v1/chat/* is reached by unauthenticated
  // visitors. The handlers still enforce their own embed-key/tenant + per-session
  // token checks (see chat.routes.ts), so we only bypass the transport-level JWT
  // preHandler here.
  publicPrefixes: ['/api/v1/chat'],
});

// Bind every authenticated request to its tenant. Registered after createService
// so it runs after the JWT preHandler has populated request.user. The public
// routes (webhooks, widget) bind their own tenant from config, the embed key or
// the session token; see the migrations under prisma/migrations.
app.addHook('preHandler', tenantScopeMiddleware());

// Capture raw body for webhook signature verification
app.addHook('preParsing', async (request, _reply, payload) => {
  if (!request.url.startsWith('/api/v1/webhooks/')) return;
  const chunks: Buffer[] = [];
  payload.on('data', (chunk: Buffer) => chunks.push(chunk));
  payload.on('end', () => {
    (request as any).rawBody = Buffer.concat(chunks);
  });
});

const prisma = getPrisma();
// With row-level policies on, the plain client is not an escape from them: it is
// the same app role, so a query without a tenant binding matches nothing. The
// public routes below use this one, which binds the tenant per transaction.
const scopedPrisma = getScopedPrisma();

// Kafka producer for human-handoff events (TOPICS.NOTIFICATIONS). Additive and
// fail-open: if the broker is unavailable the bot keeps serving; handoff events
// are simply best-effort.
const producer = new NexusProducer('chatbot-service');
try {
  await producer.connect();
  app.log.info('Kafka producer connected');
} catch (err) {
  app.log.warn({ err }, 'Kafka producer connect failed; continuing without handoff events');
}

// The readiness probe runs on the UNscoped client. A probe arrives with no JWT,
// so there is no tenant in scope, and on the bound client `SELECT 1` refuses:
// the container then answers 503 and looks crashed while it is perfectly healthy.
// This client is used for the probe and nothing else.
registerHealthRoutes(app, 'chatbot-service', [() => checkDatabase(getPrisma())]);

// The two bot webhooks and the public widget are the unauthenticated surfaces, so
// they get the tenant-scoped client. The authenticated conversation routes keep the
// plain client (they are JWT-gated and filter by tenant explicitly).
await registerWhatsAppRoutes(app, scopedPrisma, producer);
await registerTelegramRoutes(app, scopedPrisma, producer);
await registerChatRoutes(app, scopedPrisma, prisma, producer);
await registerConversationsRoutes(app, prisma);
await registerAgentsRoutes(app, scopedPrisma);

await registerGraphQL(app, prisma);

app.addHook('onClose', async () => {
  try { await producer.disconnect(); } catch (err) { app.log.warn({ err }, 'Producer disconnect failed'); }
});

await startService(app, port, async () => {
  await prisma.$disconnect();
});
