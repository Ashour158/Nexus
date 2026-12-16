/**
 * Harness for the comm public-surface suite: the REAL route modules on a real
 * Fastify app, a real Prisma client, and a real PostgreSQL database reached as the
 * non-owner application role (`nexus_app`, NOSUPERUSER NOBYPASSRLS).
 *
 * The hooks mirror src/index.ts: the JWT preHandler, tenantScopeMiddleware, and the
 * preParsing hook that keeps the raw body for Meta's HMAC.
 *
 * WHY THE ROUTE MODULES ARE IMPORTED DYNAMICALLY
 * webhook.routes.ts reads TRACKING_SECRET into a module-level constant at import
 * time, and whatsapp-outbound.routes.ts reads WHATSAPP_APP_SECRET per request. A
 * static import would be hoisted above the env setup and the tracking secret would
 * be an empty string for the whole suite. So the env is set first and the modules
 * are imported after it.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { describe } from 'vitest';
import { createTenantScopedClient, globalErrorHandler, tenantScopeMiddleware } from '@nexus/service-utils';
import { PrismaClient } from '../../../../../node_modules/.prisma/comm-client/index.js';

export const COMM_APP_URL = process.env.NEXUS_TEST_ISOLATION_APP_DATABASE_URL ?? '';
export const COMM_OWNER_URL = process.env.NEXUS_TEST_ISOLATION_DATABASE_URL ?? '';

export const JWT_SECRET = 'test-secret-value-that-is-long-enough-32';
export const TENANT_A = 'tenant-alpha';
export const TENANT_B = 'tenant-beta';
export const TRACKING_SECRET = 'tracking-secret-for-tests';
export const META_APP_SECRET = 'meta-app-secret-for-tests';

export function describeWithDb(name: string, url: string, fn: () => void): void {
  if (url) {
    describe(name, fn);
    return;
  }
  // eslint-disable-next-line no-console
  console.warn(
    `[public-surfaces] skipping "${name}": no database configured. Run scripts/verify-public-surfaces.sh`
  );
  describe.skip(name, fn);
}

export interface CommTestApp {
  app: FastifyInstance;
  prisma: PrismaClient;
  owner: PrismaClient;
  close: () => Promise<void>;
}

export async function buildCommApp(): Promise<CommTestApp> {
  process.env.TRACKING_SECRET = TRACKING_SECRET;
  process.env.WHATSAPP_APP_SECRET = META_APP_SECRET;

  const { registerWebhookRoutes } = await import('../../routes/webhook.routes.js');
  const { registerWhatsAppOutboundRoutes } = await import('../../routes/whatsapp-outbound.routes.js');
  const { registerOutboxRoutes } = await import('../../routes/outbox.routes.js');
  const { createOutboxService } = await import('../../services/outbox.service.js');
  const { createWhatsAppChannel } = await import('../../channels/whatsapp.channel.js');

  const prisma = new PrismaClient({ datasources: { db: { url: COMM_APP_URL } }, log: ['error'] });
  const owner = new PrismaClient({ datasources: { db: { url: COMM_OWNER_URL } }, log: ['error'] });
  const scoped = createTenantScopedClient(prisma);

  const app = Fastify({ logger: false });
  await app.register(fastifyJwt, { secret: JWT_SECRET });

  app.addHook('preHandler', async (request) => {
    const auth = request.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return;
    try {
      (request as unknown as { user: unknown }).user = app.jwt.verify(auth.slice('Bearer '.length));
    } catch {
      // Treated as anonymous; the route decides.
    }
  });
  app.addHook('preHandler', tenantScopeMiddleware());

  // Raw body for Meta's HMAC (mirrors src/index.ts). app.inject hands the body back
  // as a string; a socket hands back Buffers.
  app.addHook('preParsing', async (request, _reply, payload) => {
    if (!request.url.startsWith('/api/v1/whatsapp/webhook/status')) return;
    const chunks: Buffer[] = [];
    payload.on('data', (chunk: Buffer | string) =>
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    );
    payload.on('end', () => {
      (request as unknown as { rawBody?: Buffer }).rawBody = Buffer.concat(chunks);
    });
  });
  app.setErrorHandler(globalErrorHandler);

  // The scoped client and the raw client are both typed as CommPrisma, which is the
  // extended client type the routes take; the harness holds them as PrismaClients.
  const typed = scoped as unknown as Parameters<typeof registerWebhookRoutes>[2];
  // The pin client is the RAW client: a pin transaction has no tenant to bind, and the
  // scoped client refuses to open one without a tenant. CommPrisma is the extended
  // client type, so the raw client is cast at this boundary rather than at the pin.
  const pinClient = prisma as unknown as Parameters<typeof registerWebhookRoutes>[3];
  // The channel and the two transports are never exercised by these suites (the
  // tracking and status routes only touch the database), so they are minimal stubs.
  const whatsapp = createWhatsAppChannel(app.log);
  const outbox = createOutboxService(typed, {} as never, {} as never);

  await registerWebhookRoutes(app, outbox, typed, pinClient);
  await registerWhatsAppOutboundRoutes(app, typed, pinClient, whatsapp, null);
  // Registered so the suite can prove an authenticated route still returns its own
  // tenant's rows through the same scoped client.
  await registerOutboxRoutes(app, outbox);
  await app.ready();

  return {
    app,
    prisma,
    owner,
    close: async () => {
      await app.close();
      await prisma.$disconnect();
      await owner.$disconnect();
    },
  };
}

export function jwtFor(app: FastifyInstance, tenantId: string, permissions: string[]): string {
  return app.jwt.sign({
    sub: 'user-1',
    tenantId,
    email: 'agent@example.com',
    roles: ['ADMIN'],
    permissions,
  });
}

export async function resetCommDb(owner: PrismaClient): Promise<void> {
  await owner.$executeRawUnsafe(
    'TRUNCATE TABLE "CommOutbox", "WhatsAppMessage", "CallLog", "OutboxMessage", "EmailTemplate", "SmsTemplate", "EmailSequence", "SequenceStep", "SequenceEnrollment", "MailAccount" RESTART IDENTITY CASCADE'
  );
}

export async function rowsVisibleWithSetting(
  prisma: PrismaClient,
  setting: string,
  value: string | null,
  query: string
): Promise<number> {
  return prisma.$transaction(async (tx) => {
    if (value !== null) {
      await tx.$queryRawUnsafe('SELECT set_config($1, $2, true)', setting, value);
    }
    const rows = await tx.$queryRawUnsafe<Array<{ count: bigint }>>(query);
    return Number(rows[0]?.count ?? 0);
  });
}
