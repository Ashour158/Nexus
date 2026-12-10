import type { FastifyReply, FastifyRequest } from 'fastify';
import { checkToken, looksLikeApiToken } from './token.js';
import { alsStore } from '../request-context.js';
import type { ApiTokenStore } from './store.js';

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
  now?: () => Date;
  /** Called for every authenticated request; used for last-used + audit rows. */
  onAuthenticated?: (principal: ApiPrincipal, request: FastifyRequest) => Promise<void> | void;
}

function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (!header) return undefined;
  const [scheme, value] = header.split(' ');
  if (!value || scheme.toLowerCase() !== 'bearer') return undefined;
  return value.trim();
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

    const record = await opts.store.findByToken(presented);
    const check = checkToken({
      record,
      presentedToken: presented,
      storedHash: record?.tokenHash,
      requiredScopes: scopes,
      now: now(),
    });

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
    alsStore.set('tenantId', principal.tenantId);
    alsStore.set('userId', 'api-token:' + principal.tokenId);
    await opts.store.markUsed(principal.tokenId, now());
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
