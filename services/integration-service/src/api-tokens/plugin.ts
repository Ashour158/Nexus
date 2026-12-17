import type { FastifyReply, FastifyRequest } from 'fastify';
import { checkToken, looksLikeApiToken } from './token.js';
import { alsStore } from '../request-context.js';
import { enterTenantScope } from '@nexus/service-utils';
import type { TokenLimiter } from './rate-limit.js';
import type { ApiTokenStore, StoredApiToken } from './store.js';

/**
 * Fastify authentication for the external API.
 *
 * The external surface lives on its own route prefix with its own hook, so a
 * scoped token can never be used against the internal user-facing routes and a
 * user session can never be used against the external ones. That separation is
 * the point: the two principals have different powers.
 */

export interface ApiPrincipal {
  kind: 'API_TOKEN';
  tokenId: string;
  tenantId: string;
  name: string;
  scopes: string[];
  /** The person or process the token was issued to, for the audit trail. */
  createdBy?: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    apiPrincipal?: ApiPrincipal;
  }
}

export interface ApiAuthOptions {
  store: ApiTokenStore;
  limiter?: TokenLimiter;
  now?: () => Date;
  /** Called for every authenticated request; used for last-used + audit rows. */
  onAuthenticated?: (principal: ApiPrincipal, request: FastifyRequest) => Promise<void> | void;
}

function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (!header) return undefined;
  const [scheme, value, ...extra] = header.split(' ');
  if (extra.length) return undefined;
  if (!value || scheme.toLowerCase() !== 'bearer') return undefined;
  return value.trim();
}

// The shared IP guard runs before preHandler. Only an authenticated token
// can leave that bucket. A per-request cache avoids repeating the pinned
// SELECT in the authorization hook. The latter still verifies every scope.
const candidates = new WeakMap<object, Promise<StoredApiToken | null>>();
function lookup(request: object, token: string, store: ApiTokenStore) {
  let result = candidates.get(request);
  if (!result) {
    result = store.findByToken(token);
    candidates.set(request, result);
  }
  return result;
}

export function usesTokenLimit(store: ApiTokenStore) {
  return async (raw: object) => {
    const request = raw as FastifyRequest;
    const path = request.url.split('?')[0];
    if (!path.startsWith('/api/v1/ext/') || path === '/api/v1/ext/v1/oauth/token') return false;
    const token = bearerToken(request);
    if (!token || !looksLikeApiToken(token)) return false;
    const record = await lookup(request, token, store);
    return checkToken({ record, presentedToken: token, storedHash: record?.tokenHash, requiredScopes: [], now: new Date() }).ok;
  };
}

function reject(reply: FastifyReply, request: FastifyRequest, status: number, code: string, message: string) {
  return reply.code(status).send({
    success: false,
    error: { code, message, requestId: request.id },
  });
}

/**
 * Builds a preHandler that requires a scoped token.
 *
 * `scopes` are AND-ed: a route that writes quotes requires `quotes:write`. The
 * 401/403 split is deliberate — a missing or bad token is 401 (fix your
 * credentials), a token that is valid but lacks the scope is 403 (ask for the
 * scope), and an expired or revoked token is 401 with a message that says which.
 */
export function requireApiToken(scopes: string[], opts: ApiAuthOptions) {
  const now = opts.now ?? (() => new Date());

  return async function apiTokenGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const presented = bearerToken(request);
    if (!presented || !looksLikeApiToken(presented)) {
      return void reject(
        reply,
        request,
        401,
        'UNAUTHORIZED',
        'A scoped API token is required (Authorization: Bearer nx_live_...)'
      );
    }

    const record = await lookup(request, presented, opts.store);
    const check = checkToken({
      record,
      presentedToken: presented,
      storedHash: record?.tokenHash,
      requiredScopes: scopes,
      now: now(),
    });

    if (record && opts.limiter && (check.ok || check.rejection === 'INSUFFICIENT_SCOPE')) {
      try {
        const decision = await opts.limiter(record.id);
        reply.header('RateLimit-Limit', decision.limit);
        reply.header('RateLimit-Remaining', decision.remaining);
        reply.header('RateLimit-Reset', decision.resetSeconds);
        if (!decision.allowed) {
          reply.header('Retry-After', decision.resetSeconds);
          return void reject(reply, request, 429, 'RATE_LIMIT_EXCEEDED', 'Token request limit reached');
        }
      } catch {
        return void reject(reply, request, 503, 'RATE_LIMIT_UNAVAILABLE', 'Token quota service unavailable');
      }
    }
    if (!check.ok) {
      const status = check.rejection === 'INSUFFICIENT_SCOPE' ? 403 : 401;
      const code =
        check.rejection === 'INSUFFICIENT_SCOPE'
          ? 'FORBIDDEN'
          : check.rejection === 'EXPIRED'
            ? 'TOKEN_EXPIRED'
            : check.rejection === 'REVOKED'
              ? 'TOKEN_REVOKED'
              : 'UNAUTHORIZED';
      return void reject(reply, request, status, code, check.message ?? 'Invalid API token');
    }

    const principal: ApiPrincipal = {
      kind: 'API_TOKEN',
      tokenId: record!.id,
      tenantId: record!.tenantId,
      name: record!.name,
      scopes: record!.scopes,
      createdBy: record!.createdBy ?? null,
    };
    request.apiPrincipal = principal;
    // Seed the request context with the TOKEN's tenant. Every tenant-scoped
    // Prisma query in this service reads it from here, and that extension is
    // fail-closed: without this line an external call would either throw or, on
    // the legacy fail-open setting, run unscoped. The tenant comes from the token
    // record, never from the request.
    enterTenantScope({ tenantId: principal.tenantId, userId: 'api-token:' + principal.tokenId });
    alsStore.set('tenantId', principal.tenantId);
    alsStore.set('userId', 'api-token:' + principal.tokenId);
    await opts.store.markUsed(principal.tenantId, principal.tokenId, now());
    await opts.onAuthenticated?.(principal, request);
  };
}

/** Reads the principal a guarded route is running under. */
export function apiPrincipal(request: FastifyRequest): ApiPrincipal {
  const principal = request.apiPrincipal;
  if (!principal) {
    throw new Error('Route is not behind requireApiToken');
  }
  return principal;
}
