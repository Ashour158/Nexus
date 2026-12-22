import 'dotenv/config';
import { startTracing } from '@nexus/service-utils/tracing';

import {
  checkDatabase, publishAccessState,
  createService,
  globalErrorHandler,
  optionalEnv,
  registerHealthRoutes,
  requireEnv,
  startService,
} from '@nexus/service-utils';
import rateLimit from '@fastify/rate-limit';
import type { RouteOptions } from 'fastify';
import { NexusProducer } from '@nexus/kafka';
import { UnifiedAuditLogger } from './lib/unified-audit.js';
import { PrismaClient } from '../../../node_modules/.prisma/auth-client/index.js';
import { buildDatabaseUrl } from '@nexus/service-utils/db';
import { createAuthPrisma, createAuthPrismaRaw } from './prisma.js';
import { createTenantScopedClient, enterTenantScope } from '@nexus/service-utils';
import { useRawPrismaForAuthLookups } from './services/session-auth.js';
import { registerRawLookupClient } from './lib/raw-lookup-client.js';
import { registerAllRoutes } from './routes/index.js';
import { registerGraphQL } from './graphql/index.js';
import { isIpAllowed } from './services/ip-restriction.service.js';
import { JwksKeyStore } from './lib/jwt.js';
import {
  getSigningPrivateKey,
  getCurrentPublicKey,
  getAllPublicKeys,
  storeKeyPair,
} from './jwt-keys.js';

startTracing({ serviceName: 'auth-service' });
const prismaHealth = new PrismaClient({
  datasources: {
    db: {
      url: buildDatabaseUrl({ connectionLimit: 5, poolTimeout: 10 }),
    },
  },
});
const prisma = createAuthPrisma();
/**
 * Request-path client: every query runs in a transaction that binds
 * `app.current_tenant_id`, so the Postgres policies have something to match.
 * The two email-keyed lookups below run before a tenant exists and use the raw
 * client through withAuthEmail (see src/lib/email-scope.ts).
 */
const scopedPrisma = createTenantScopedClient(prisma);
// The pre-tenant lookups pin a credential and read the row it names (withAuthEmail
// and its siblings). They cannot use the guarded client: it refuses to run with no
// tenant in scope, which is exactly the state they run in, and it refuses raw
// queries and transactions alike. Registering the guarded client here is what made
// GET /bff/auth/auth/workspaces answer 500 on the eighth deploy drill - a login
// that could not start - so these two hold a client with no tenant guard, and it is
// for these pins only.
const prismaRaw = createAuthPrismaRaw();
registerRawLookupClient(prismaRaw);
useRawPrismaForAuthLookups(prismaRaw);
const producer = new NexusProducer('auth-service');
// Shared best-effort logger to the unified audit stream (TOPICS.AUDIT). Reuses
// the connected `producer` above, so it shares the producer's connect/disconnect
// lifecycle (guarded below) — no separate Kafka connection is opened.
const unifiedAudit = new UnifiedAuditLogger(producer);

const keyStore = new JwksKeyStore({ rotationDays: Number(process.env.JWT_ROTATION_DAYS ?? 90) });

// Active RS256 signing key material as PEM. fast-jwt (via @fastify/jwt) accepts
// PEM strings / Node KeyObjects but NOT jose's CryptoKey handles, so we always
// derive the key material as PEM here and convert to Node KeyObjects below.
let activePrivatePem: string;
let activePublicPem: string;

const privatePem = await getSigningPrivateKey();
const publicPem = await getCurrentPublicKey();
if (privatePem && publicPem) {
  const allPublic = await getAllPublicKeys();
  const currentKid = Object.entries(allPublic).find(([, v]) => v === publicPem)?.[0] ?? crypto.randomUUID();
  await keyStore.importKeyPair(currentKid, privatePem, publicPem);
  for (const [kid, pem] of Object.entries(allPublic)) {
    if (kid === currentKid) continue;
    await keyStore.importKeyPair(kid, pem, pem);
  }
  activePrivatePem = privatePem;
  activePublicPem = publicPem;
} else {
  const kid = await keyStore.generateKeyPair();
  const keyRecord = (keyStore as unknown as { keys: Array<{ kid: string; privateKey: import('node:crypto').KeyLike; publicKey: import('node:crypto').KeyLike; createdAt: Date }> }).keys.at(-1)!;
  const privateKeyPem = (keyRecord.privateKey as import('node:crypto').KeyObject).export({ type: 'pkcs8', format: 'pem' }) as string;
  const publicKeyPem = (keyRecord.publicKey as import('node:crypto').KeyObject).export({ type: 'spki', format: 'pem' }) as string;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (Number(process.env.JWT_ROTATION_DAYS ?? 90) * 24 * 60 * 60 * 1000));
  await storeKeyPair(kid, privateKeyPem, publicKeyPem, now.toISOString(), expiresAt.toISOString());
  activePrivatePem = privateKeyPem;
  activePublicPem = publicKeyPem;
}

const env = requireEnv(['DATABASE_URL', 'JWT_SECRET']);
const port = Number(optionalEnv('PORT', '3000'));
const jwtSecret = env.JWT_SECRET;

const latestKey = (keyStore as unknown as { keys: Array<{ privateKey: import('node:crypto').KeyLike; publicKey: import('node:crypto').KeyLike }> }).keys.at(-1);
if (!latestKey) throw new Error('No JWT keys available');

const app = await createService({
  name: 'auth-service',
  port,
  jwtSecret,
  jwtPrivateKey: activePrivatePem,
  jwtPublicKey: activePublicPem,
  corsOrigins: optionalEnv('CORS_ORIGINS', 'http://localhost:3000').split(',').map((s) => s.trim()),
  // The invitee has no account yet, so the invitation link itself is the
  // credential: preview and accept must work without a bearer token. Only the
  // invitee surface is listed here - the admin surface at `/api/v1/invitations`
  // is authenticated and permission-gated, and deliberately NOT covered by this
  // prefix (note the singular `invite` vs plural `invitations`).
  publicPrefixes: ['/api/v1/auth/invite/'],
});

registerHealthRoutes(app, 'auth-service', [() => checkDatabase(prismaHealth)]);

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

app.addHook('onRoute', (routeOptions: RouteOptions) => {
  if (
    routeOptions.url.includes('/login') ||
    routeOptions.url.includes('/forgot-password') ||
    routeOptions.url.includes('/reset-password') ||
    routeOptions.url.includes('/mfa/verify') ||
    // Accepting an invitation creates a user and issues a session, so it gets
    // the same tight budget as login rather than the global 300/min.
    routeOptions.url.includes('/auth/invite/accept')
  ) {
    routeOptions.config = {
      ...routeOptions.config,
      rateLimit: { max: 10, timeWindow: '1 minute' },
    };
  }
  if (routeOptions.url.includes('/users/:slug/availability')) {
    routeOptions.config = {
      ...routeOptions.config,
      rateLimit: { max: 20, timeWindow: '1 minute' },
    };
  }
});

try {
  await producer.connect();
  app.log.info('Kafka producer connected');
} catch (err) {
  app.log.warn({ err }, 'Kafka producer connect failed; continuing without event publishing');
}

app.addHook('onClose', async () => {
  try { await producer.disconnect(); } catch (err) { app.log.warn({ err }, 'Producer disconnect failed'); }
});

// JWKS public endpoint — consumed by all other services for JWT verification
app.get('/.well-known/jwks.json', async (_request, reply) => {
  return reply.send(await keyStore.getJwks());
});

app.addHook('preHandler', async (request, reply) => {
  const user = (request as any).user as { tenantId?: string } | undefined;
  if (!user?.tenantId) return; // unauthenticated routes — skip IP check
  if (request.routeOptions.url === '/api/v1/auth/session-state') return;
  try {
    const ip = request.ip;
    const result = await isIpAllowed(prisma, user.tenantId, ip);
    if (!result.allowed) {
      return reply.code(403).send({ success: false, error: { code: 'IP_RESTRICTED', message: result.reason ?? 'Access denied by IP restriction policy' } });
    }
  } catch {
    // fail-open: any error allows the request through
  }
});

// Bind the request's tenant for the RLS session, after the JWT hook has run.
app.addHook('preHandler', async (request) => {
  const tenantId = (request as unknown as { requestContext?: { get: (k: string) => unknown } })
    .requestContext?.get('tenantId');
  const user = (request as unknown as { user?: { sub?: string } }).user;
  if (typeof tenantId === 'string' && tenantId) {
    enterTenantScope({ tenantId, userId: user?.sub });
  }
});

app.addHook('preHandler', async (request, reply) => {
  const member = request.user as { sub: string; tenantId: string; accessVersion?: number; email?: string; type?: string } | undefined;
  if (!member) return;
  if (member.type === 'mfa_challenge' || member.type === 'refresh') return reply.code(401).send();
  if (member.accessVersion === undefined && !member.email) return;
  if (!member.sub || !member.tenantId) return reply.code(401).send();
  const row = await scopedPrisma.user.findFirst({
    where: { id: member.sub, tenantId: member.tenantId, isActive:true, tenant:{ isActive:true } },
    select: { accessVersion:true }
  });
  if (!row || row.accessVersion !== (member.accessVersion ?? 0)) {
    return reply.code(401).send({success:false,error:{code:'SESSION_REVOKED',message:'Please sign in again.',requestId:request.id}});
  }
  await publishAccessState(member,true).catch(() => request.log.warn('Access cache unavailable'));
});
app.get('/api/v1/auth/session-state', async (request,reply) => {
  if (!(request.user as {sub?:string})?.sub) return reply.code(401).send();
  return reply.header('Cache-Control','no-store').code(204).send();
});

await registerAllRoutes(app, scopedPrisma, producer, keyStore, unifiedAudit);
await registerGraphQL(app, scopedPrisma, keyStore);

await startService(app, port, async () => {
  await prisma.$disconnect();
  await prismaHealth.$disconnect();
});
