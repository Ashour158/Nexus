import { DirectoryUserParam } from '../lib/directory-user-id.js';
import { resolveUserPermissions } from '../lib/permissions.js';
import { usageService, commandInput, planInput } from '../services/usage.service.js';
import { checkPermission, PERMISSIONS, runInTenantScope } from '@nexus/service-utils';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { verifyInternalServiceToken } from '@nexus/service-utils';
import type { AuthPrisma } from '../prisma.js';

/**
 * Internal service-to-service routes for auth-service.
 *
 * These endpoints are NOT authenticated with an end-user JWT. They self-verify
 * the shared `x-service-token` (INTERNAL_SERVICE_TOKEN) header through the one
 * verifier every service uses, `packages/service-utils/src/internal-service-token.ts`.
 * The shared `createService` bootstrap skips its global
 * JWT preHandler for `/api/v1/internal/*` requests that carry a valid service
 * token (see packages/service-utils/src/server.ts), so this in-route check is
 * the authoritative gate for these routes.
 */

/**
 * Gate for the internal (docker-network-only) routes.
 *
 * It delegates to `verifyInternalServiceToken` in `@nexus/service-utils`, the one place
 * `INTERNAL_SERVICE_TOKEN` is compared. That verifier accepts the current token and, while
 * `INTERNAL_SERVICE_TOKEN_PREVIOUS` is set, the previous one as well, so a rotation runs as a
 * sequence of deploys rather than a flag day; it compares in constant time; and it refuses
 * when neither is configured.
 *
 * What stood here before: `req.headers['x-service-token'] === process.env.INTERNAL_SERVICE_TOKEN`,
 * an exact match against the current token only. It made this service the one that 401'd every
 * caller still presenting the previous token while the rest of the mesh accepted both. The
 * comparison is gone; the history below stays, because the branch it describes got through
 * review on the strength of a claim about another service that was not true.
 *
 * FAILS CLOSED. An unset `INTERNAL_SERVICE_TOKEN` refuses every request to these routes.
 * It used to `return true` in that case, on the reasoning that "these routes are not
 * exposed through the public gateway, and requiring a token that no one is configured to
 * send would 401 every internal caller". Both halves of that reasoning were wrong.
 *
 * What the permit branch exposed, exactly: packages/service-utils/src/server.ts only
 * bypasses the global JWT preHandler for internal paths when the request carries a
 * MATCHING service token, so with the token unset nothing is bypassed and the preHandler
 * still demands a user JWT. This was therefore not unauthenticated access. It was worse in
 * a quieter way: any authenticated tenant user's JWT satisfied the preHandler and then
 * this helper returned true, so an ordinary user reached an internal surface designed to
 * be service-only, with no service token at all. The reports route constrains its reads by
 * the manager's own tenant, so this was not a raw cross-tenant read - say that plainly,
 * because overstating it would be the same failure as the comment that understated it.
 *
 * When it bites: docker-compose.yml gives every service `${INTERNAL_SERVICE_TOKEN:-}`, so
 * an environment file without that line yields an empty string and the branch is live.
 * scripts/prod/secrets-init.sh writes the variable, so a host built that way was not
 * exposed. A missing secret must look like a closed door, not an open one.
 *
 * The comment that used to sit here claimed this mirrored "the permissive when
 * unconfigured contract crm-service uses for its own internal routes". crm-service's
 * helper is `Boolean(expected && token === expected)`: it fails closed. A false claim of
 * consistency with an existing pattern is what got this branch through review, which is
 * why the claim is corrected here rather than deleted.
 */
export function verifyServiceToken(req: FastifyRequest): boolean {
  return verifyInternalServiceToken(req.headers['x-service-token']);
}

export async function registerInternalRoutes(
  app: FastifyInstance,
  prisma: AuthPrisma
): Promise<void> {
  await app.register(
    async (r) => {
      const usage = usageService(prisma);
      const tenant = (request: FastifyRequest) => {
        const id = request.headers['x-tenant-id'];
        return verifyServiceToken(request) && typeof id === 'string' && id.trim() ? id.trim() : null;
      };
      async function eligible(tenantId: string, criteria: { role?: string; managerId?: string }) {
        const candidates = await prisma.user.findMany({
          where: { tenantId, isActive: true, tenant: { isActive: true },
            ...(criteria.role ? { userRoles: { some: { role: { tenantId, name: criteria.role } } } }
              : { id: criteria.managerId }) },
          orderBy: { id: 'asc' },
          select: { id: true, userRoles: { select: { role: {
            select: { tenantId: true, name: true, permissions: true },
          } } } },
        });
        return candidates.filter(user => checkPermission(resolveUserPermissions(user.userRoles
          .map(link => link.role).filter(role => role.tenantId === tenantId)).permissions,
          PERMISSIONS.APPROVALS.DECIDE)).map(user => user.id);
      }
      // Automation can resolve active recipients without obtaining directory
      // details or inheriting the approval workflow's decision permission.
      r.post('/internal/workflow-recipients', async (req, reply) => {
        const tenantId = tenant(req);
        if (!tenantId) return reply.code(403).send({ success: false });
        const { target } = z.object({ target: z.string().trim().min(1).max(160) }).parse(req.body);
        const rows = await runInTenantScope({ tenantId }, () => prisma.user.findMany({
          where: { tenantId, isActive: true, tenant: { isActive: true },
            OR: [{ id: target }, { userRoles: { some: { role: { tenantId, name: target } } } }] },
          select: { id: true }, orderBy: { id: 'asc' },
        }));
        const ids = rows.map(row => row.id);
        return { success: true, data: { userIds: ids.includes(target) ? [target] : ids } };
      });
      r.get('/internal/users/by-role', async (req, reply) => {
        const tenantId = tenant(req);
        if (!tenantId) return reply.code(403).send({ success: false });
        const { role } = z.object({ role: z.string().trim().min(1).max(160) }).parse(req.query);
        const userIds = await runInTenantScope({ tenantId }, () => eligible(tenantId, { role }));
        return { success: true, data: { userIds } };
      });
      r.get('/internal/users/:id/manager', async (req, reply) => {
        const tenantId = tenant(req);
        if (!tenantId) return reply.code(403).send({ success: false });
        const { id } = DirectoryUserParam.parse(req.params);
        const managerId = await runInTenantScope({ tenantId }, async () => {
          const profile = await prisma.userProfile.findFirst({ where: { tenantId, userId: id }, select: { managerId: true } });
          if (!profile?.managerId || profile.managerId === id) return null;
          return (await eligible(tenantId, { managerId: profile.managerId }))[0] ?? null;
        });
        return { success: true, data: { managerId } };
      });

      r.post('/internal/statement-names', async (request, reply) => {
        const tenantId = tenant(request);
        if (!tenantId) return reply.code(403).send({ success: false });
        const input = z.object({ ids: z.array(z.string().min(1).max(160)).min(1).max(500), renewalOwnersOnly: z.boolean().optional(), approvalOwnersOnly: z.boolean().optional() }).safeParse(request.body);
        if (!input.success) return reply.code(400).send({ success: false });
        if (input.data.renewalOwnersOnly && input.data.approvalOwnersOnly) return reply.code(400).send({ success: false });
        if (input.data.renewalOwnersOnly || input.data.approvalOwnersOnly) {
          const required = input.data.approvalOwnersOnly ? PERMISSIONS.APPROVALS.DECIDE : PERMISSIONS.CONTRACTS.READ;
          const candidates = await runInTenantScope({ tenantId }, () => prisma.user.findMany({
            where: { tenantId, isActive: true, tenant: { isActive: true }, id: { in: input.data.ids } },
            select: { id: true, userRoles: { select: { role: {
              select: { tenantId: true, name: true, permissions: true },
            } } } },
          }));
          const data = candidates.filter(user => {
            const { permissions } = resolveUserPermissions(user.userRoles.map(link => link.role)
              .filter(role => role.tenantId === tenantId));
            return checkPermission(permissions, required);
          }).map(({ id }) => ({ id, eligible: true }));
          return { success: true, data };
        }
        const data = await runInTenantScope({ tenantId }, () => prisma.user.findMany({
          where: { tenantId, id: { in: input.data.ids } },
          select: { id: true, firstName: true, lastName: true },
        }));
        return { success: true, data };
      });
      // Resolve current principals, never a stored bearer or grants captured at scheduling time.
      r.post('/internal/report-audience', async (request, reply) => {
        const tenantId = tenant(request);
        if (!tenantId) return reply.code(403).send({ success: false });
        const input = z.object({
          ownerId: z.string().min(1),
          recipients: z.array(z.string().email()).min(1).max(100),
        }).safeParse(request.body);
        if (!input.success) return reply.code(400).send({ success: false });
        const { ownerId, recipients } = input.data;
        return runInTenantScope({ tenantId }, async () => {
          const users = await prisma.user.findMany({
            where: { tenantId, isActive: true, tenant: { isActive: true },
              OR: [{ id: ownerId }, { emailVerified: true, email: { in: recipients, mode: 'insensitive' } }] },
            select: { id: true, email: true, emailVerified: true, userRoles: { select: { role: {
              select: { tenantId: true, name: true, permissions: true },
            } } } },
          });
          const data = users.map(user => {
            const { roleNames, permissions } = resolveUserPermissions(user.userRoles.map(link => link.role)
              .filter(role => role.tenantId === tenantId));
            return { sub: user.id, email: user.emailVerified ? user.email : null, roles: roleNames, permissions };
          });
          return { success: true, data };
        });
      });
      r.post('/internal/usage', async (request, reply) => {
        const tenantId = tenant(request);
        if (!tenantId) return reply.code(403).send({ success: false });
        const command = commandInput.safeParse(request.body);
        if (!command.success) return reply.code(400).send({ success: false });
        const data = await runInTenantScope({ tenantId }, () => usage.apply(tenantId, command.data));
        return { success: true, data };
      });
      r.get('/internal/usage', async (request, reply) => {
        const tenantId = tenant(request);
        if (!tenantId) return reply.code(403).send({ success: false });
        const data = await runInTenantScope({ tenantId }, () => usage.summary(tenantId));
        return { success: true, data };
      });
      r.put('/internal/usage/plan', async (request, reply) => {
        const tenantId = tenant(request);
        if (!tenantId) return reply.code(403).send({ success: false });
        const value = planInput.safeParse(request.body);
        if (!value.success) return reply.code(400).send({ success: false });
        await runInTenantScope({ tenantId }, () => usage.provision(tenantId, value.data));
        return { success: true };
      });
      /**
       * GET /api/v1/internal/users/:id/reports[?recursive=true]
       *
       * Returns the reports of manager `:id`, constrained to the manager's own
       * tenant. Consumed by crm-service `team-resolver.ts` to resolve
       * `team`-scoped record visibility for SALES_MANAGERs.
       *   - default            → DIRECT reports only (`UserProfile.managerId == :id`)
       *   - `?recursive=true`   → the WHOLE reporting sub-tree (all transitive
       *                           descendants), so a VP sees skip-level reports'
       *                           records, not just their direct line. Walked
       *                           breadth-first over the in-tenant manager graph
       *                           with a visited-set, so a stray cycle can never
       *                           loop (writes are already cycle-guarded).
       *
       * Shape: { success: true, data: [{ id, userId, managerId, tenantId, jobTitle, department }] }
       * where `id` is the report's userId (the stable user identifier the
       * caller keys off). Fails closed to an empty list when the manager has no
       * profile / no reports.
       */
      r.get('/internal/users/:id/reports', async (req, reply) => {
        if (!verifyServiceToken(req)) {
          return reply.code(401).send({
            success: false,
            error: { code: 'UNAUTHORIZED', message: 'Unauthorized', requestId: req.id },
          });
        }

        const parsed = DirectoryUserParam.safeParse(req.params);
        if (!parsed.success) {
          return reply.code(400).send({
            success: false,
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Invalid manager id',
              details: parsed.error.flatten(),
              requestId: req.id,
            },
          });
        }
        const managerId = parsed.data.id;
        const prismaAny = prisma as any;

        // Derive the tenant to scope the lookup. The authenticated caller's JWT
        // tenant is the most reliable source (a manager operates within their own
        // tenant, and may not have a UserProfile row at all); fall back to the
        // manager's profile tenant, then an explicit x-tenant-id header.
        const jwtTenant = (req.user as { tenantId?: string } | undefined)?.tenantId;
        const managerProfile = await prismaAny.userProfile.findFirst({
          where: { userId: managerId },
          select: { tenantId: true },
        });
        const headerTenant = req.headers['x-tenant-id'];
        const tenantId =
          (typeof jwtTenant === 'string' && jwtTenant.length > 0 ? jwtTenant : undefined) ??
          managerProfile?.tenantId ??
          (typeof headerTenant === 'string' && headerTenant.trim().length > 0
            ? headerTenant
            : undefined);

        // Without a resolvable tenant we cannot safely scope — return empty
        // (team-resolver collapses this to own-scope, the safe default).
        if (!tenantId) {
          return reply.send({ success: true, data: [] });
        }

        type ProfileRow = {
          userId: string;
          managerId: string | null;
          tenantId: string;
          jobTitle: string | null;
          department: string | null;
        };
        const select = {
          userId: true,
          managerId: true,
          tenantId: true,
          jobTitle: true,
          department: true,
        };

        const rawRecursive = req.query as { recursive?: string } | undefined;
        const recursive = /^(true|1|yes|on)$/i.test(String(rawRecursive?.recursive ?? ''));

        let reports: ProfileRow[];
        if (recursive) {
          // Full sub-tree. One tenant-scoped fetch, then BFS over the
          // managerId → reports adjacency collecting every transitive descendant.
          // A visited-set bounds the walk so a stray cycle can never loop.
          const all: ProfileRow[] = await prismaAny.userProfile.findMany({
            where: { tenantId },
            select,
          });
          const childrenByManager = new Map<string, ProfileRow[]>();
          for (const p of all) {
            if (!p.managerId) continue;
            const bucket = childrenByManager.get(p.managerId);
            if (bucket) bucket.push(p);
            else childrenByManager.set(p.managerId, [p]);
          }
          const collected = new Map<string, ProfileRow>();
          const queue: string[] = [managerId];
          const seen = new Set<string>([managerId]);
          while (queue.length > 0) {
            const current = queue.shift()!;
            for (const child of childrenByManager.get(current) ?? []) {
              if (seen.has(child.userId)) continue;
              seen.add(child.userId);
              collected.set(child.userId, child);
              queue.push(child.userId);
            }
          }
          reports = [...collected.values()];
        } else {
          reports = await prismaAny.userProfile.findMany({
            where: { managerId, tenantId },
            select,
          });
        }

        const data = reports.map((p: ProfileRow) => ({
          id: p.userId,
          userId: p.userId,
          managerId: p.managerId,
          tenantId: p.tenantId,
          jobTitle: p.jobTitle,
          department: p.department,
        }));

        return reply.send({ success: true, data });
      });
    },
    { prefix: '/api/v1' }
  );
}
