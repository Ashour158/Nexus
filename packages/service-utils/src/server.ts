import { checkUserAccess } from './user-access.js';
import { checkCommercialAccess } from './commercial-access.js';
import { createdReference, recordSources, registerReference } from './record-reference.js';
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply, type RawServerDefault } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import fastifyCors from '@fastify/cors';
import fastifyHelmet from '@fastify/helmet';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import fastifyRateLimit from '@fastify/rate-limit';
import { fastifyRequestContext } from '@fastify/request-context';
import { proxyTrust } from './proxy-trust.js';
import { createRedisClient } from './redis.js';
import { registerSwagger, isSwaggerEnabled } from './swagger.js';
import { ValidationError } from './errors.js';
import { flattenValidationError } from './validation.js';
import { registerVersionRoute, httpRequestsTotal, httpRequestDuration } from './health.js';
import pino from 'pino';
import * as Sentry from '@sentry/node';
import { type KeyObject } from 'node:crypto';
// JWKS resolution is shared with the standalone GraphQL/context verifier so REST
// and GraphQL enforce exactly the same trust model against one keyset cache.
import { resolveJwksPublicKey } from './verify-token.js';
// Central authorization + audit + body guards (security hardening).
// Enforced here rather than per route so a route added tomorrow is covered.
import {
  evaluateRouteAccess,
  isAuthOnlyRoute,
  isRouteAuthorizationEnabled,
  resolveRouteRequirement,
} from './route-authorization.js';
import {
  auditResourceForPath,
  createAuditTrail,
  isAuditTrailEnabled,
  isMutatingMethod,
  registerAuditTrailShutdown,
  type AuditPublisher,
} from './audit-trail.js';
import { auditRecovery } from './audit-recovery.js';
import { auditSpool } from './audit-spool.js';
import { registerBodyGuards } from './input-guard.js';
import { isInternalServiceRoute, pathOnly } from './internal-service-route.js';
import {
  MESH_CAPABILITY_HEADER,
  MeshCapabilityError,
  recordMeshInternalAuth,
  verifyMeshCapabilityToken,
} from './mesh-capability.js';

/** Pull the raw JWT out of the request's Authorization: Bearer header. */
function rawBearerToken(request: { headers?: Record<string, unknown> }): string {
  const auth = (request.headers?.authorization as string | undefined) ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : auth;
  if (!token) throw new Error('Missing bearer token');
  return token;
}


if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    tracesSampleRate: 0.05,
    environment: process.env.NODE_ENV ?? 'development',
  });
}

export interface ServiceConfig {
  name: string;
  port: number;
  jwtSecret: string;
  corsOrigins: string[];
  enableMultipart?: boolean;
  /** When provided, fastify-jwt is configured to fetch JWKS from this URL instead of a static secret. */
  jwksUrl?: string;
  /** Optional RS256 private key for JWT signing (overrides static secret). PEM string or KeyObject. */
  jwtPrivateKey?: KeyObject | string;
  /** Optional RS256 public key for JWT verification (used with jwtPrivateKey). PEM string or KeyObject. */
  jwtPublicKey?: KeyObject | string;
  /** Additional URL prefixes that should skip JWT verification. */
  publicPrefixes?: string[];
  /** Return true only for a verified external principal governed by its own limiter. */
  usesExternalTokenLimit?: (request: object) => Promise<boolean>;
  /**
   * Audit publisher override, for tests only. Left undefined everywhere in
   * production: the trail then uses the shared Kafka producer, exactly as
   * before. It exists so a test can put a stub that hangs behind the real
   * `onResponse` hook and assert what the hook does with it, which needs no
   * broker and no Kafka client.
   */
  auditPublisher?: AuditPublisher;
}


/** Routes that skip JWT verification (Section 35 + public auth flows). */
function isPublicRoute(url: string, method: string): boolean {
  const path = pathOnly(url);
  if (
    path.startsWith('/health') ||
    path.startsWith('/metrics') ||
    path.startsWith('/ready') ||
    path === '/version'
  ) {
    return true;
  }
  /** OpenAPI docs (RR-H17) — swagger-ui + generated document, no JWT. */
  if (path === '/openapi.json' || path === '/docs' || path.startsWith('/docs/')) {
    return true;
  }
  /** Public comm-service email open/click tracking (no JWT on pixel / webhook). */
  if (path.startsWith('/api/v1/webhooks/')) {
    return true;
  }
  /** WhatsApp Cloud API — Meta status webhook (no JWT). */
  if ((method === 'POST' || method === 'GET') && path === '/api/v1/whatsapp/webhook/status') {
    return true;
  }
  /** Public scheduling — user availability lookup (rate-limited, no JWT). */
  if (method === 'GET' && /^\/api\/v1\/users\/[^/]+\/availability$/.test(path)) {
    return true;
  }
  /** Public meeting booking via scheduler token (validated against User.bookingToken). */
  if (method === 'POST' && path === '/api/v1/activities/public-meeting') {
    return true;
  }
  /** Public booking token validation (used by CRM to verify scheduler tokens). */
  if (method === 'GET' && /^\/api\/v1\/users\/by-booking-token\/.+/.test(path)) {
    return true;
  }
  /** CRM → blueprint transition check (service token + tenant header; no end-user JWT). */
  if (method === 'POST' && path === '/api/v1/blueprints/internal/validate-transition') {
    return true;
  }
  if (
    method === 'POST' &&
    (path === '/api/v1/auth/login' ||
      path === '/api/v1/auth/register' ||
      path === '/api/v1/auth/refresh' ||
      path === '/api/v1/auth/revoke' ||
      path === '/api/v1/auth/forgot-password' ||
      path === '/api/v1/auth/reset-password' ||
      /^\/api\/v1\/auth\/saml\/callback\/.+/.test(path))
  ) {
    return true;
  }
  /** Public workspace lookup by email — powers the multi-workspace login picker. */
  if (method === 'GET' && path === '/api/v1/auth/workspaces') {
    return true;
  }
  if (method === 'GET' && (/^\/api\/v1\/auth\/saml\/metadata/.test(path) || /^\/api\/v1\/auth\/saml\/login\/.+/.test(path))) {
    return true;
  }
  /** JWKS public endpoint */
  if (method === 'GET' && path === '/.well-known/jwks.json') {
    return true;
  }
  /** Service-to-service (verify `x-service-token` in-route). */
  if (path.startsWith('/api/v1/internal/reporting')) {
    return true;
  }
  if (path.startsWith('/api/v1/internal/outbox')) {
    return true;
  }
  if (path.startsWith('/api/v1/internal/codes')) {
    return true;
  }
  /**
   * Customer satisfaction survey response. The customer clicks a link in an
   * email and has no account: the unguessable, single-use, expiring token in the
   * path IS the credential (see ticket-service csat.service.ts). Nothing here
   * reads or writes tenant data without that token.
   */
  if (method === 'POST' && /^\/api\/v1\/csat\/respond\/[A-Za-z0-9_-]{16,}$/.test(path)) {
    return true;
  }
  /** CRM public deal room (buyer link; no JWT). */
  if (method === 'GET' && /^\/api\/v1\/deal-rooms\/[^/]+\/public$/.test(path)) {
    return true;
  }
  return false;
}

/** Section 35 — Fastify Service Bootstrap (plugins, JWT, hooks; health via Section 48 `registerHealthRoutes`). */
import { externalProvidersEnabled, providerOperation } from './provider-policy.js';

export async function createService(config: ServiceConfig): Promise<FastifyInstance<RawServerDefault>> {
  const logger = pino({
    level: process.env.LOG_LEVEL || 'info',
    transport:
      process.env.NODE_ENV === 'development'
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined,
  });

  const proxy = proxyTrust();
  const app = Fastify({
    loggerInstance: logger,
    requestIdHeader: 'x-request-id',
    requestIdLogLabel: 'requestId',
    trustProxy: proxy.trustProxy,
    genReqId: () => crypto.randomUUID(),
  });

  app.addHook('onReady', proxy.refresh);
  app.addHook('onClose', async () => proxy.close());

  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'", 'https:'],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: [],
      },
    },
  });

  await app.register(fastifyCookie, {
    secret: config.jwtSecret,
    parseOptions: {},
  });

  const isProd = process.env.NODE_ENV === 'production';
  const safeOrigins = config.corsOrigins.filter((o) => {
    if (isProd && (o.includes('localhost') || o.includes('127.0.0.1'))) {
      app.log.warn({ origin: o }, 'Stripping localhost from CORS origins in production');
      return false;
    }
    return true;
  });

  await app.register(fastifyCors, {
    origin: safeOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Tenant-Id', 'X-Service-Token', 'Idempotency-Key', 'X-Request-Id'],
  });

  // JWKS URL may be provided explicitly or via AUTH_JWKS_URL env (so services can
  // opt into verifying auth-service's RS256 tokens without a code change).
  const jwksUrl = config.jwksUrl ?? process.env.AUTH_JWKS_URL;
  if (config.jwtPrivateKey && config.jwtPublicKey) {
    await app.register(fastifyJwt as any, {
      secret: { private: config.jwtPrivateKey, public: config.jwtPublicKey },
      sign: { algorithm: 'RS256' },
    });
  } else if (jwksUrl) {
    await app.register(fastifyJwt as any, {
      // fast-jwt hands the secret callback only the decoded payload (no header),
      // so read the raw token off the request to recover its `kid`.
      secret: (request: any) => resolveJwksPublicKey(jwksUrl, rawBearerToken(request)),
      verify: { algorithms: ['RS256'] },
    });
  } else {
    await app.register(fastifyJwt as any, {
      secret: config.jwtSecret,
      sign: { algorithm: 'HS256' },
    });
  }

  if (config.enableMultipart) {
    await app.register(fastifyMultipart, {
      limits: { fileSize: 100 * 1024 * 1024 },
    });
  }

  // Rate limiting (Section 35) — memory store by default; Redis when available for distributed consistency
  // 600/min per (tenant,user). The old default of 100 was set as if one page
  // view were one request, but a dashboard route here fans out to 6-8 parallel
  // calls, so ~15 page views a minute — ordinary browsing — tripped the limit.
  // This is an abuse ceiling, not a pacing mechanism; it must sit well above
  // what an engaged human generates. Per-IP login flooding is handled
  // separately by the per-email login-throttle (see allowList below).
  const configuredMax = parseInt(process.env.RATE_LIMIT_MAX ?? '600', 10);
  // Keep the stricter auth budget on the shared identity-aware limiter.
  const rateLimitMax = config.name === 'auth-service' ? Math.min(300, configuredMax) : configuredMax;
  const rateLimitWindow = process.env.RATE_LIMIT_WINDOW ?? '1 minute';
  // The store's client disables the offline queue on purpose, and that is a
  // different fix from the bounded defaults in createRedisClient(). `skipOnError`
  // below only helps if the store FAILS: a queued command does not fail, it waits
  // for the connection attempt to give up (10 s by ioredis's default connectTimeout,
  // measured), so every request on every service sat behind an unavailable Redis
  // and the safety valve could never fire. With the
  // offline queue off, a command issued while the connection is not ready rejects
  // immediately, the plugin surfaces the error, `skipOnError` swallows it and the
  // request proceeds unthrottled. Bounded retries are not enough here: three
  // retries is still seconds added to every request during an outage.
  const rateLimitRedis = process.env.REDIS_URL
    ? createRedisClient({ enableOfflineQueue: false })
    : undefined;
  try {
    await app.register(fastifyRateLimit as any, {
      max: rateLimitMax,
      timeWindow: rateLimitWindow,
      redis: rateLimitRedis,
      // Authentication has its own tighter budget. Keep replicas on a common
      // counter without charging unrelated CRM reads against session checks.
      ...(config.name === 'auth-service' ? { nameSpace: 'fastify-rate-limit-auth:' } : {}),
      skipOnError: true,
      // Never rate-limit infra probes: liveness/readiness health checks and
      // Prometheus /metrics scrapes all originate from a single IP with no JWT,
      // so they share one bucket and would trip the limit — starving the probe
      // and marking the container unhealthy (→ restart loops under an orchestrator).
      allowList: (req: any) => {
        const path = pathOnly(req.url);
        if (config.usesExternalTokenLimit && path.startsWith('/api/v1/ext/') &&
            path !== '/api/v1/ext/v1/oauth/token') {
          return config.usesExternalTokenLimit(req);
        }
        if (
          path.startsWith('/health') ||
          path.startsWith('/metrics') ||
          path.startsWith('/ready') ||
          path === '/version'
        ) return true;
        // `/auth/login` is unauthenticated, so it can't be keyed per-user — it falls
        // back to per-IP. Behind the single-IP web BFF, every user's login shares one
        // bucket, so a login wave (mass onboarding, or the Monday-morning peak) trips
        // the limit and legitimate logins are rejected. Login already has its own
        // per-EMAIL brute-force control (login-throttle: lockout after repeated
        // failures) + uniform errors, so the generic IP limiter is the wrong tool
        // here and is removed for login. All other routes stay limited.
        return path.endsWith('/auth/login');
      },
      keyGenerator: (req: any) => {
        // Bucket per authenticated (tenant, user) so one busy tenant can't starve
        // the rest. BOTH ids come from the JWT payload — NOT the `x-tenant-id`
        // header. The header is absent on any direct API client and (critically)
        // the web BFF proxies every user through one server IP, so a header-gated
        // key collapses the whole deployment into a single IP bucket. The JWT is
        // present on every authenticated request and already carries tenantId+sub.
        const auth = req.headers.authorization as string | undefined;
        if (auth?.startsWith('Bearer ')) {
          try {
            const payload = JSON.parse(Buffer.from(auth.split('.')[1], 'base64url').toString());
            if (payload.tenantId && payload.sub) return `${payload.tenantId}:${payload.sub}`;
            if (payload.sub) return `u:${payload.sub}`;
          } catch { /* ignore malformed JWT — fall through to IP */ }
        }
        // Unauthenticated (login, refresh, public scheduling) → per-IP.
        const headerTenant = req.headers['x-tenant-id'] as string | undefined;
        return headerTenant ? `${headerTenant}:${req.ip}` : req.ip;
      },
      // The returned object is THROWN and lands in globalErrorHandler, which
      // decides the status from `statusCode` / `code` / `message` at the TOP
      // level. Returning only the nested envelope left all three undefined, so
      // every 429 check missed and throttles were served as 500 INTERNAL_ERROR
      // — clients saw "server broken" instead of "back off", and days of audit
      // reports blamed random services for what was one shared limiter.
      errorResponseBuilder: (_req: any, context: any) => {
        const message = `Rate limit exceeded. Retry after ${context.after}.`;
        return {
          statusCode: 429,
          code: 'RATE_LIMITED',
          message,
          success: false,
          error: { code: 'RATE_LIMITED', message },
        };
      },
    });
  } catch (err) {
    app.log.warn({ err }, 'Failed to register rate-limit plugin; continuing without rate limiting');
  }

  if (rateLimitRedis) {
    // Disconnect with the app. A reconnecting client holds the event loop open,
    // which blocks a graceful shutdown and any test process that built a service.
    app.addHook('onClose', async () => {
      rateLimitRedis.disconnect();
    });
  }

  await app.register(fastifyRequestContext, {
    defaultStoreValues: () => ({ tenantId: '', userId: '', requestId: '' }),
  });

  app.addHook('onRequest', async (request) => {
    (request.requestContext as { set: (key: string, value: string) => void }).set('requestId', request.id);
    // Extract and propagate distributed trace context
    const traceparent = request.headers['traceparent'] as string | undefined;
    if (traceparent) {
      (request.requestContext as { set: (key: string, value: string) => void }).set('traceparent', traceparent);
    }
  });

  // Section 48 — record every response into the shared Prometheus collectors
  // (nexus_http_requests_total / nexus_http_request_duration_seconds). The
  // `route` label is the ROUTE PATTERN (`/api/v1/deals/:id`), never the raw
  // URL — raw URLs embed record ids and would explode label cardinality.
  // Errored requests are covered too: `globalErrorHandler` (and Fastify's
  // default handler) still sends a reply, so `onResponse` fires with the final
  // status code. An `onError` recorder would run BEFORE the error handler
  // assigns that status and double-count against this hook, so it is
  // deliberately omitted. Infra probes (/health, /ready, /metrics, /version)
  // are excluded: scrapers hit them constantly with always-200/fast responses,
  // which would dilute 5xx-rate denominators and p95 latency on quiet services.
  const isInfraProbe = (path: string): boolean =>
    path.startsWith('/health') ||
    path.startsWith('/metrics') ||
    path.startsWith('/ready') ||
    path === '/version';
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unmatched';
    if (isInfraProbe(pathOnly(request.url))) return;
    const labels = {
      method: request.method,
      route,
      status_code: String(reply.statusCode),
      service: config.name,
    };
    httpRequestsTotal.inc(labels);
    httpRequestDuration.observe(labels, reply.elapsedTime / 1000);
  });

  // Section 35 — API Versioning + Rate Limiting + Security headers on every response
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-API-Version', 'v1');
    // NOTE: Rate-limit headers are set by @fastify/rate-limit when active.
    // Do NOT emit fake headers — they break client backoff logic and monitoring.
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    return payload;
  });

  app.addHook('preHandler', async (request, reply) => {
    const path = pathOnly(request.url);
    // The registered pattern, not the raw URL: it is what the capability policy
    // table is keyed on, and it keeps the counter's cardinality bounded.
    const routeLabel =
      (request as { routeOptions?: { url?: string } }).routeOptions?.url ?? 'unmatched';

    // A request that presents a capability token is decided by that token alone.
    // It is checked before the shared-secret branch, and a token that fails is a
    // refusal rather than a fall back to the secret: a broken keyset has to look
    // like a closed door, not like a quiet downgrade to tenant-blind auth.
    const capabilityToken = request.headers[MESH_CAPABILITY_HEADER];
    if (typeof capabilityToken === 'string' && capabilityToken.length > 0) {
      try {
        const principal = await verifyMeshCapabilityToken(capabilityToken, {
          service: config.name,
          method: request.method,
          path: routeLabel === 'unmatched' ? path : routeLabel,
        });
        recordMeshInternalAuth({ service: config.name, route: routeLabel, branch: 'capability' });
        (request.requestContext as { set: (key: string, value: string) => void }).set(
          'tenantId',
          principal.tenant
        );
        return;
      } catch (error) {
        const code = error instanceof MeshCapabilityError ? error.code : 'MESH_TOKEN_MALFORMED';
        recordMeshInternalAuth({
          service: config.name,
          route: routeLabel,
          branch: 'refused',
          reason: code,
        });
        return reply.code(401).send({
          success: false,
          error: { code, message: 'Internal capability token refused', requestId: request.id },
        });
      }
    }

    // Internal service-to-service routes self-verify `x-service-token` in-route;
    // bypass the end-user JWT preHandler ONLY when a matching token is present.
    // This runs BEFORE the isPublicRoute check so it also covers internal routes
    // that isPublicRoute lists (e.g. /internal/reporting|outbox|codes) — those
    // touch tenant-scoped Prisma and would otherwise throw under fail-closed.
    if (isInternalServiceRoute(path, request.headers as Record<string, unknown>)) {
      recordMeshInternalAuth({ service: config.name, route: routeLabel, branch: 'legacy' });
      // These routes skip the JWT tenant-seeding below, so seed tenant context
      // from the `x-tenant-id` header the internal caller sends (e.g. workflow
      // automation nodes, reporting clients). Without this, tenant-scoped Prisma
      // ops in an internal route throw under fail-closed enforcement (RR-H2).
      // Routes that also read tenantId from the body still work; this makes the
      // ALS path consistent. A request without a matching x-service-token does
      // NOT enter here (isInternalServiceRoute → false) and falls through to the
      // isPublicRoute / JWT handling below, preserving prior behavior.
      const tenantHeader = request.headers['x-tenant-id'];
      if (typeof tenantHeader === 'string' && tenantHeader.length > 0) {
        (request.requestContext as { set: (key: string, value: string) => void }).set(
          'tenantId',
          tenantHeader
        );
      }
      return;
    }
    if (isPublicRoute(path, request.method)) return;
    if (config.publicPrefixes?.some((prefix) => path.startsWith(prefix))) return;

    try {
      await request.jwtVerify();
      const payload = request.user as { tenantId: string; sub: string; passwordChangeOnly?: boolean };
      if (payload.passwordChangeOnly && !(config.name === 'auth-service' && request.method === 'POST' && path === '/api/v1/auth/change-password')) {
        return reply.code(403).send({ success: false, error: {
          code: 'PASSWORD_CHANGE_REQUIRED', message: 'Change your temporary password before continuing.', requestId: request.id,
        }});
      }
      const ctx = request.requestContext as { set: (key: string, value: string) => void };
      ctx.set('tenantId', payload.tenantId);
      ctx.set('userId', payload.sub);
      // Only the auth-service signs user grants, now carrying accessVersion.
      // JWKS also accepts prior RS256 sessions until their access token expires.
      // Legacy HMAC service principals have no membership at auth-service.
      if (config.name !== 'auth-service' && (jwksUrl || 'accessVersion' in payload || 'type' in payload)) {
        try {
          if (!(await checkUserAccess(payload, request.headers.authorization))) {
            return reply.code(401).send({success:false,error:{code:'SESSION_REVOKED',message:'Please sign in again.',requestId:request.id}});
          }
        } catch {
          return reply.code(503).send({success:false,error:{code:'SERVICE_UNAVAILABLE',message:'Account status unavailable.',requestId:request.id}});
        }
      }
    } catch {
      return reply.code(401).send({
        success: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Invalid or expired token',
          requestId: request.id,
        },
      });
    }
  });

  // ─── Central route authorization ───────────────────────────────────────────
  //
  // Per-route `requirePermission(...)` preHandlers are the primary gate, but
  // coverage is uneven across ~35 services and a route that forgets one is
  // reachable by any authenticated seat in the tenant (including READ_ONLY).
  // This hook derives the requirement from the URL itself (see
  // route-authorization.ts) and runs AFTER the JWT preHandler above, so
  // `request.user` is already verified and `tenantId` comes from the signed
  // token, never from a request header.
  //
  // Routes whose path names no catalogue resource keep the existing
  // authentication-only footing and are reported once at boot, so the remaining
  // gap is visible instead of assumed away. `NEXUS_ROUTE_AUTHZ=off` is the
  // emergency rollback and logs a warning.
  const routeAuthorizationEnabled = isRouteAuthorizationEnabled();
  const unmappedRoutes = new Set<string>();

  app.addHook('onRoute', (route) => {
    if (!routeAuthorizationEnabled) return;
    const url = typeof route.url === 'string' ? route.url : '';
    if (!url.startsWith('/')) return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (typeof method !== 'string') continue;
      if (isPublicRoute(pathOnly(url), method)) continue;
      if (isAuthOnlyRoute(url)) continue;
      if (!resolveRouteRequirement(method, url).enforced) {
        unmappedRoutes.add(`${method.toUpperCase()} ${url}`);
      }
    }
  });

  app.addHook('onReady', async () => {
    if (!routeAuthorizationEnabled) {
      app.log.warn(
        'NEXUS_ROUTE_AUTHZ is off: central route authorization is DISABLED for this service'
      );
      return;
    }
    if (unmappedRoutes.size > 0) {
      app.log.warn(
        { service: config.name, count: unmappedRoutes.size, routes: [...unmappedRoutes].slice(0, 40) },
        'routes with no mapped permission namespace: authenticated but not resource-authorized centrally'
      );
    }
  });

  app.addHook('preHandler', async (request, reply) => {
    if (!routeAuthorizationEnabled) return;
    const path = pathOnly(request.url);
    if (isPublicRoute(path, request.method)) return;
    if (isInternalServiceRoute(path, request.headers as Record<string, unknown>)) return;
    if (isAuthOnlyRoute(path)) return;

    const user = request.user as { permissions?: string[]; sub?: string; tenantId?: string } | undefined;
    // No verified principal: the JWT preHandler above has already answered 401,
    // or this route is on a public prefix. Nothing to authorize.
    if (!user) return;

    const decision = evaluateRouteAccess(user.permissions ?? [], request.method, path);
    if (decision.allowed) return;

    app.log.warn(
      { service: config.name, path, method: request.method, userId: user.sub, resources: decision.resources },
      'route authorization denied'
    );
    return reply.code(403).send({
      success: false,
      error: {
        code: 'FORBIDDEN',
        message: `Permission required for ${decision.resources.join(', ') || path}`,
        requestId: request.id,
      },
    });
  });

  // ─── Audit trail on mutating requests ──────────────────────────────────────
  //
  // Only the verified JWT principal supplies the tenant. No body, query or
  // user-supplied tenant header can select a different subscription.
  app.addHook('preHandler', async (request) => {
    const principal = request.user as { tenantId?: string } | undefined;
    if (!principal) return; // public callbacks and trusted service maintenance
    await checkCommercialAccess(principal.tenantId ?? '', config.name, request.routeOptions.url ?? '');
  });

  // Register only committed creates. A metadata outage cannot roll back a legal document.
  if (process.env.METADATA_SERVICE_URL && recordSources.has(config.name)) {
    const baseUrl = process.env.METADATA_SERVICE_URL;
    app.addHook('preSerialization', async (request, reply, payload) => {
      const convertedRfq = config.name === 'finance-service' && reply.statusCode === 200 &&
        request.routeOptions.url === '/api/v1/rfqs/:id/convert';
      if (request.method === 'POST' && (reply.statusCode === 201 || convertedRfq)) {
        const user = request.user as { tenantId?: string; sub?: string } | undefined;
        const entry = createdReference(config.name, pathOnly(request.url), user, payload);
        if (entry) {
          await registerReference(baseUrl, entry).catch(() => {
            request.log.warn({ entityType: entry.entityType, entityId: entry.entityId }, 'Record registration failed after retry');
          });
        }
      }
      return payload;
    });
  }

  // One hook covers every service: who (verified JWT subject), what (route
  // pattern + record id), and the outcome, published to nexus.compliance.audit
  // where audit-consumer stores it append-only. Bodies are deliberately not
  // recorded. Publishing never fails the customer's request; gaps are logged and
  // counted (see audit-trail.ts).
  const recoveryKey = process.env.AUDIT_RECOVERY_KEY || process.env.ENCRYPTION_MASTER_KEY;
  const spool = process.env.AUDIT_SPOOL_DIR
    ? await auditSpool(process.env.AUDIT_SPOOL_DIR, config.name, recoveryKey)
    : undefined;
  const auditTrail = createAuditTrail({
    spool,
    recovery: !config.auditPublisher && rateLimitRedis && recoveryKey
      ? auditRecovery(rateLimitRedis, config.name, recoveryKey)
      : undefined,
    logger: app.log,
    enabled: isAuditTrailEnabled(),
    publisher: config.auditPublisher,
  });
  // A deploy or a container restart would otherwise discard whatever is still
  // queued: the process exits and the trail has a hole nothing counted and
  // nothing logged. Fastify awaits this hook inside close(), so the flush
  // finishes before startService reaches process.exit (see audit-trail.ts).
  registerAuditTrailShutdown(app, auditTrail);

  const recordMutation = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!auditTrail.enabled) return;
    if (!isMutatingMethod(request.method)) return;
    const path = pathOnly(request.url);
    if (path.startsWith('/health') || path.startsWith('/ready') || path.startsWith('/metrics')) return;
    // Service-to-service internal calls carry no end-user principal and are
    // audited by their own callers' request trails.
    if (isInternalServiceRoute(path, request.headers as Record<string, unknown>)) return;

    const user = request.user as
      | { sub?: string; tenantId?: string; roles?: string[] }
      | undefined;
    const params = (request.params ?? {}) as Record<string, unknown>;
    const resourceId = typeof params.id === 'string' ? params.id : undefined;
    const routePattern =
      (request as unknown as { routeOptions?: { url?: string } }).routeOptions?.url ?? path;

    await auditTrail.record({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      action: `${request.method.toLowerCase()} ${routePattern}`,
      resource: auditResourceForPath(path),
      ...(resourceId ? { resourceId } : {}),
      actorId: user?.sub ?? 'anonymous',
      actorType: user?.sub ? 'user' : 'anonymous',
      tenantId: user?.tenantId ?? 'system',
      metadata: {
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
        roles: user?.roles ?? [],
        outcome: reply.statusCode < 400 ? 'success' : 'failure',
        service: config.name,
      },
      ...(request.ip ? { ipAddress: request.ip } : {}),
      ...(typeof request.headers['user-agent'] === 'string'
        ? { userAgent: request.headers['user-agent'] }
        : {}),
      correlationId: request.id,
    });
  };
  if (spool) {
    // An acknowledged HTTP mutation must survive a source restart even
    // while both Kafka and Redis are unavailable.
    app.addHook('onSend', async (request, reply, payload) => {
      await recordMutation(request, reply);
      return payload;
    });
  } else {
    app.addHook('onResponse', recordMutation);
  }

  // Reject prototype-pollution keys and non-JSON bodies before any handler or
  // route validator sees them (see input-guard.ts).
  registerBodyGuards(app as unknown as Parameters<typeof registerBodyGuards>[0], {
    logger: app.log,
    oauthTokenForm: config.name === 'integration-service',
  });

  // RR-H18 — uniform validation. A zod-aware validator compiler so any route
  // that declares a zod schema (`{ schema: { body: zodSchema } }`) validates
  // through the same path, and failures surface as ValidationError → 422 +
  // flatten() via `globalErrorHandler`. Non-zod (JSON) schemas pass through
  // unchanged. No route currently declares a route-level schema, so this is
  // inert for existing traffic and additive for future zod route schemas.
  app.setValidatorCompiler(({ schema }: { schema: unknown }) => {
    const s = schema as { safeParse?: (d: unknown) => { success: boolean; data?: unknown; error?: unknown } };
    if (typeof s?.safeParse !== 'function') {
      return (data: unknown) => ({ value: data });
    }
    return (data: unknown) => {
      const result = s.safeParse!(data);
      if (result.success) return { value: result.data };
      // Returning a NexusError (422) so the shared error handler renders the
      // standard envelope with flatten() details.
      return {
        error: new ValidationError(
          'Validation failed',
          flattenValidationError(result.error)
        ) as unknown as Error,
      };
    };
  });
  app.setSchemaErrorFormatter((errors) => {
    return new ValidationError('Validation failed', flattenValidationError(errors)) as unknown as Error;
  });

  // Only mount the public documentation routes on explicit opt-in.
  if (isSwaggerEnabled()) {
    await registerSwagger(app as unknown as FastifyInstance, { name: config.name });
  }

  if (!externalProvidersEnabled()) {
    app.addHook('preHandler', async (request, reply) => {
      if (providerOperation(config.name, request.method, request.routeOptions.url ?? '')) {
        return reply.code(503).send({ success: false, error: {
          code: 'PROVIDER_DISABLED', message: 'External providers are disabled for this deployment.', requestId: request.id,
        } });
      }
    });
  }

  registerVersionRoute(app as unknown as FastifyInstance, config.name);

  return app as unknown as FastifyInstance<RawServerDefault>;
}

/**
 * Listen on `port` after `registerRoutes`, and register graceful shutdown on SIGINT / SIGTERM.
 */
export async function startService(
  app: FastifyInstance<RawServerDefault>,
  port: number,
  registerRoutes: (app: FastifyInstance<RawServerDefault>) => Promise<void>
): Promise<void> {
  // API versions discovery endpoint (Section 35)
  app.get('/api/versions', async (_request, reply) => {
    reply.header('Cache-Control', 'public, max-age=300');
    return {
      success: true,
      data: {
        current: 'v1',
        versions: [
          { version: 'v1', status: 'active' as const, docsUrl: '/docs' },
        ],
      },
    };
  });

  await registerRoutes(app);
  await app.listen({ port, host: '0.0.0.0' });
  app.log.info(`Service listening on port ${port}`);

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, async () => {
      app.log.info(`${signal} received, shutting down`);
      await app.close();
      process.exit(0);
    });
  }
}
