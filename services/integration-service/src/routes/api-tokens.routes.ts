import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { NotFoundError, PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import { alsStore } from '../request-context.js';
import { API_SCOPES, validateScopes } from '../api-tokens/token.js';
import type { ApiTokenStore } from '../api-tokens/store.js';

/**
 * Token management, on the internal (JWT + permission) surface only.
 *
 * A token cannot mint another token: creating one requires a person with
 * `integrations:manage`, which is the same permission that already governs
 * webhook secrets. The plaintext is returned exactly once, at creation.
 */

const CreateTokenSchema = z.object({
  name: z.string().min(1).max(100),
  scopes: z.array(z.enum(API_SCOPES)).min(1),
  /** Days until the token expires; omit for no expiry (discouraged, but allowed). */
  expiresInDays: z.number().int().min(1).max(730).optional(),
});

const IdParams = z.object({ id: z.string().min(1) });

const RotateSchema = z.object({
  /**
   * How long the replaced secret keeps working. Long enough for a caller to
   * deploy the new one, short enough that a leak does not live for a week.
   */
  graceSeconds: z.number().int().min(0).max(604800).optional(),
});

/**
 * Tenant + actor come from the request context the JWT preHandler populates, the
 * same source the rest of this service uses — so a token admin route can never be
 * scoped to a tenant the caller is not in.
 */
function tenantId(): string {
  const value = alsStore.get('tenantId');
  if (typeof value !== 'string' || value.length === 0) {
    throw new ValidationError('Request is not tenant-scoped');
  }
  return value;
}

function actorId(): string {
  const value = alsStore.get('userId');
  return typeof value === 'string' ? value : 'unknown';
}

export async function registerApiTokenRoutes(
  app: FastifyInstance,
  store: ApiTokenStore
): Promise<void> {
  const routes = async (r: FastifyInstance) => {
    r.post(
      '/integrations/api-tokens/:id/rotate',
      { preHandler: requirePermission(PERMISSIONS.INTEGRATIONS.MANAGE) },
      async (request, reply) => {
        const params = IdParams.safeParse(request.params);
        if (!params.success) throw new ValidationError('invalid token id');
        const parsed = RotateSchema.safeParse(request.body ?? {});
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());

        const result = await store.rotate(tenantId(), params.data.id, {
          graceSeconds: parsed.data.graceSeconds ?? 3600,
          rotatedBy: actorId(),
        });
        if (!result) throw new NotFoundError('ApiToken', params.data.id);

        // The new plaintext is shown here and never again.
        return reply.send({
          success: true,
          data: {
            token: result.token,
            record: result.record,
            previous: {
              id: result.previous.id,
              rotatedAt: result.previous.rotatedAt ?? null,
              expiresAt: result.previous.expiresAt ?? null,
            },
          },
        });
      }
    );

    r.get(
      '/integrations/api-tokens',
      { preHandler: requirePermission(PERMISSIONS.INTEGRATIONS.READ) },
      async (_request, reply) => {
        const rows = await store.list(tenantId());
        return reply.send({ success: true, data: rows });
      }
    );

    r.post(
      '/integrations/api-tokens',
      { preHandler: requirePermission(PERMISSIONS.INTEGRATIONS.MANAGE) },
      async (request, reply) => {
        const parsed = CreateTokenSchema.safeParse(request.body);
        if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
        const problems = validateScopes(parsed.data.scopes);
        if (problems.length > 0) throw new ValidationError(problems.join('; '));

        const expiresAt = parsed.data.expiresInDays
          ? new Date(Date.now() + parsed.data.expiresInDays * 24 * 60 * 60 * 1000)
          : null;

        const { record, token } = await store.create({
          tenantId: tenantId(),
          name: parsed.data.name,
          scopes: parsed.data.scopes,
          expiresAt,
          createdBy: actorId(),
        });

        return reply.code(201).send({
          success: true,
          data: record,
          // Shown once. There is no endpoint that returns it again.
          token,
          meta: { note: 'Store this token now; it cannot be retrieved later.' },
        });
      }
    );

    r.delete(
      '/integrations/api-tokens/:id',
      { preHandler: requirePermission(PERMISSIONS.INTEGRATIONS.MANAGE) },
      async (request, reply) => {
        const params = IdParams.safeParse(request.params);
        if (!params.success) throw new ValidationError('Invalid params', params.error.flatten());
        const revoked = await store.revoke(tenantId(), params.data.id, actorId());
        if (!revoked) {
          return reply.code(404).send({
            success: false,
            error: { code: 'NOT_FOUND', message: 'API token not found', requestId: request.id },
          });
        }
        return reply.send({ success: true, data: revoked });
      }
    );
  };
  // Browser requests arrive via /bff/integration, which prepends /api/v1.
  // Retain the legacy internal path with the identical JWT and permission hooks.
  await app.register(routes, { prefix: '/api/v1' });
  await app.register(routes);
}
