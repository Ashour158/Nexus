/**
 * Harness for the chatbot public-surface suite: the REAL route modules on a real
 * Fastify app, a real Prisma client, and a real PostgreSQL database reached as the
 * non-owner application role (`nexus_app`, NOSUPERUSER NOBYPASSRLS).
 *
 * The hooks below are the same pair src/index.ts registers, in the same order: the
 * JWT preHandler, then tenantScopeMiddleware, plus the preParsing hook that keeps
 * the raw body for Meta's HMAC. Outbound HTTP (Telegram, Meta, the internal
 * services) is stubbed HERE, at the fetch boundary, so the suite runs on a machine
 * with no network and no vendor credentials, and the request we would have sent is
 * captured for the test to assert on.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { describe } from 'vitest';
import { createTenantScopedClient, globalErrorHandler, tenantScopeMiddleware } from '@nexus/service-utils';
import { PrismaClient } from '../../../../../node_modules/.prisma/chatbot-client/index.js';
import { registerWhatsAppRoutes } from '../../routes/whatsapp.routes.js';
import { registerTelegramRoutes } from '../../routes/telegram.routes.js';
import { registerChatRoutes } from '../../routes/chat.routes.js';
import { registerConversationsRoutes } from '../../routes/conversations.routes.js';

/** The application role (RLS applies). */
export const CHATBOT_APP_URL = process.env.NEXUS_TEST_CHATBOT_APP_DATABASE_URL ?? '';
/** The database owner (RLS bypassed): setup, teardown, negative controls only. */
export const CHATBOT_OWNER_URL = process.env.NEXUS_TEST_CHATBOT_OWNER_DATABASE_URL ?? '';

export const JWT_SECRET = 'test-secret-value-that-is-long-enough-32';
export const TENANT_A = 'tenant-alpha';
export const TENANT_B = 'tenant-beta';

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


export type { OutboundCall } from './fetch-stub.setup.js';
import type { OutboundCall } from './fetch-stub.setup.js';

export interface ChatbotTestApp {
  app: FastifyInstance;
  prisma: PrismaClient;
  owner: PrismaClient;
  /** Everything the app tried to send out of the process. */
  outbound: OutboundCall[];
  close: () => Promise<void>;
}

export async function buildChatbotApp(): Promise<ChatbotTestApp> {
  // The stub is installed by src/__tests__/support/fetch-stub.setup.ts, before this
  // module loaded, so the HTTP clients captured it. Here we only read what it recorded.
  const outbound = ((globalThis as unknown as { __outboundCalls?: OutboundCall[] }).__outboundCalls ??
    []) as OutboundCall[];
  const prisma = new PrismaClient({ datasources: { db: { url: CHATBOT_APP_URL } }, log: ['error'] });
  const owner = new PrismaClient({ datasources: { db: { url: CHATBOT_OWNER_URL } }, log: ['error'] });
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

  // Raw body for the Meta signature (mirrors src/index.ts).
  app.addHook('preParsing', async (request, _reply, payload) => {
    if (!request.url.startsWith('/api/v1/webhooks/')) return;
    const chunks: Buffer[] = [];
    // app.inject hands the body back as a string, a socket hands back Buffers.
    payload.on('data', (chunk: Buffer | string) =>
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    );
    payload.on('end', () => {
      (request as unknown as { rawBody?: Buffer }).rawBody = Buffer.concat(chunks);
    });
    // Fastify wants the (possibly replaced) stream back. Returning nothing hands
    // the handler an empty body, which is exactly what a 404 or a 401 here looks like.
    return payload;
  });
  app.setErrorHandler(globalErrorHandler);

  const typed = scoped as unknown as PrismaClient;
  await registerWhatsAppRoutes(app, typed, null);
  await registerTelegramRoutes(app, typed, null);
  await registerChatRoutes(app, typed, prisma, null);
  await registerConversationsRoutes(app, typed);
  await app.ready();

  return {
    app,
    outbound,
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

export async function resetChatbotDb(owner: PrismaClient): Promise<void> {
  await owner.$executeRawUnsafe(
    'TRUNCATE TABLE "ConversationMessage", "Conversation", "OutboxMessage" RESTART IDENTITY CASCADE'
  );
}

/** Rows the policies admit for a given transaction-local setting value. */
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
