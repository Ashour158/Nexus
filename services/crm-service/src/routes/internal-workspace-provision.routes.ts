/**
 * Internal: provision a brand-new tenant's CRM so it does not open empty.
 *
 * Called by auth-service immediately after it creates the tenant row, before any
 * session exists. That timing is the whole risk: there is no request-scoped
 * tenant to inherit, so the tenant id arrives in the request.
 *
 * How the tenant is established, and what is enforced here:
 *   1. `x-service-token` must verify against INTERNAL_SERVICE_TOKEN. Missing or
 *      wrong is 401 and nothing is written.
 *   2. The tenant id must be present in the body AND in `x-tenant-id`, and the two
 *      must be identical. A caller that names one tenant in the body and another
 *      in the header is refused rather than silently provisioned for one of them;
 *      that disagreement is the shape that turns a provisioning helper into a
 *      cross-tenant write hole.
 *   3. The id must look like a tenant id (UUID). Anything else is refused before
 *      a row is created, so a typo cannot leave records under an id that will
 *      never be read.
 *
 * NOT enforced yet, stated plainly: this route cannot tell whether the tenant id
 * exists in auth-service. Existence is the caller's assertion today. Closing that
 * needs an auth-service internal existence check called from here, which is the
 * next piece of this work; until then this route refuses malformed and
 * contradictory ids, not invented ones.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { runInTenantScope, verifyInternalServiceToken } from '@nexus/service-utils';
import { alsStore } from '../request-context.js';
import type { CrmPrisma } from '../prisma.js';
import {
  createWorkspaceProvisionService,
  DEFAULT_WORKSPACE_SPEC,
  type ProvisionSpec,
} from '../services/workspace-provision.service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function header(req: FastifyRequest, name: string): string | null {
  const raw = req.headers[name];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

function refuse(reply: FastifyReply, code: number, errorCode: string, message: string, requestId: string) {
  return reply.code(code).send({ success: false, error: { code: errorCode, message, requestId } });
}

/**
 * Bind the tenant for the duration of the write, twice, because two different
 * mechanisms read it:
 *   - `runInTenantScope` binds `app.current_tenant_id` for the request-path
 *     Prisma client, which wraps every query in a transaction that sets it (the
 *     Postgres policies match on it).
 *   - `alsStore` is what the fail-closed tenant extension in `prisma.ts` reads;
 *     without it the extension throws TenantContextError instead of writing.
 * Both are keyed to the id that passed the token, header and shape checks, so a
 * write cannot land under a tenant the caller did not name.
 */
function inTenantScope<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  alsStore.set('tenantId', tenantId);
  return runInTenantScope({ tenantId, userId: 'internal:workspace-provision' }, fn);
}

export function registerInternalWorkspaceProvisionRoutes(app: FastifyInstance, prisma: CrmPrisma): void {
  const provisioning = createWorkspaceProvisionService(prisma);

  app.post('/api/v1/internal/workspace-provision', async (request, reply) => {
    const requestId = request.id;

    // 1. Fail closed on the service token. No token, no write.
    if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
      return refuse(reply, 401, 'UNAUTHORIZED', 'A valid x-service-token is required', requestId);
    }

    const body = (request.body ?? {}) as { tenantId?: unknown; spec?: unknown; ownerId?: unknown };
    const bodyTenant = typeof body.tenantId === 'string' ? body.tenantId : null;
    const headerTenant = header(request, 'x-tenant-id');

    // 2. The tenant must be named once, consistently.
    if (!bodyTenant) {
      return refuse(reply, 400, 'TENANT_REQUIRED', 'tenantId is required in the body', requestId);
    }
    if (!headerTenant) {
      return refuse(reply, 400, 'TENANT_REQUIRED', 'x-tenant-id header is required', requestId);
    }
    if (bodyTenant !== headerTenant) {
      return refuse(
        reply,
        409,
        'TENANT_MISMATCH',
        'tenantId in the body does not match x-tenant-id; refusing to provision for either',
        requestId
      );
    }

    // 3. Refuse an id that cannot be a tenant id, before anything is written.
    if (!UUID_RE.test(bodyTenant)) {
      return refuse(reply, 400, 'TENANT_INVALID', 'tenantId is not a tenant id', requestId);
    }

    // The spec is optional. auth-service, at signup, sends none and gets the
    // default workspace (one sales pipeline, five stages with their required
    // fields, and the tagged sample records); a caller that wants something else
    // sends its own. A supplied spec is still validated, because a caller that
    // takes the trouble to describe a workspace should hear about a malformed one
    // rather than silently get the default.
    const supplied = body.spec as ProvisionSpec | undefined;
    if (
      supplied !== undefined &&
      (typeof supplied !== 'object' || !supplied.pipeline || !Array.isArray(supplied.pipeline.stages))
    ) {
      return refuse(reply, 400, 'SPEC_INVALID', 'spec.pipeline.stages is required when a spec is supplied', requestId);
    }
    const spec: ProvisionSpec = supplied ?? ({ ...DEFAULT_WORKSPACE_SPEC, ownerId: '' } as ProvisionSpec);
    const ownerId = typeof body.ownerId === 'string' && body.ownerId.length > 0 ? body.ownerId : spec.ownerId;
    if (!ownerId) {
      return refuse(reply, 400, 'OWNER_REQUIRED', 'ownerId is required', requestId);
    }

    const outcome = await inTenantScope(bodyTenant, () =>
      provisioning.provisionWorkspace(bodyTenant, { ...spec, ownerId })
    );
    return reply.code(outcome.status === 'provisioned' ? 201 : 200).send({ success: true, data: outcome });
  });

  app.post('/api/v1/internal/workspace-provision/samples/remove', async (request, reply) => {
    const requestId = request.id;
    if (!verifyInternalServiceToken(request.headers['x-service-token'])) {
      return refuse(reply, 401, 'UNAUTHORIZED', 'A valid x-service-token is required', requestId);
    }
    const body = (request.body ?? {}) as { tenantId?: unknown };
    const bodyTenant = typeof body.tenantId === 'string' ? body.tenantId : null;
    const headerTenant = header(request, 'x-tenant-id');
    if (!bodyTenant || !headerTenant || bodyTenant !== headerTenant) {
      return refuse(reply, 409, 'TENANT_MISMATCH', 'tenantId must be present and consistent', requestId);
    }
    if (!UUID_RE.test(bodyTenant)) {
      return refuse(reply, 400, 'TENANT_INVALID', 'tenantId is not a tenant id', requestId);
    }
    const removed = await inTenantScope(bodyTenant, () => provisioning.removeSamples(bodyTenant));
    return reply.code(200).send({ success: true, data: removed });
  });
}
