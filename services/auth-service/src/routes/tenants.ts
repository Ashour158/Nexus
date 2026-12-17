import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { checkPermission, NotFoundError, PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import { PatchTenantSchema } from '@nexus/validation';
import type { AuthPrisma } from '../prisma.js';

const steps = z.object({
  profile: z.boolean(), pipeline: z.boolean(), team: z.boolean(), import: z.boolean(), done: z.boolean(),
}).partial().strict();

const patch = z.object({ completed: z.boolean().optional(), steps: steps.optional() }).strict()
  .refine(body => body.completed !== undefined || Object.keys(body.steps ?? {}).length > 0);
const stored = z.object({ completed: z.boolean(), steps, updatedAt: z.string().datetime() }).strict();
const empty = { completed: false, steps: {}, updatedAt: new Date(0).toISOString() };

function progress(settings: Record<string, unknown>, jwt: JwtPayload) {
  const initialized = settings.onboarding !== undefined;
  return {
    ...(initialized ? stored.parse(settings.onboarding) : empty),
    initialized, tenantId: jwt.tenantId,
    canManage: checkPermission(jwt.permissions ?? [], PERMISSIONS.SETTINGS.UPDATE),
  };
}

// Both tenant-setting writers acquire the same database row lock before reading
// any JSON. The scoped transaction binds RLS and the audit row to the update.
async function lockedSettings(tx: Pick<AuthPrisma, '$queryRaw'>, tenantId: string) {
  const [row] = await tx.$queryRaw<Array<{ settings: unknown }>>`
    SELECT "settings" FROM "Tenant" WHERE "id" = ${tenantId} AND "isActive" = TRUE FOR UPDATE
  `;
  if (!row) throw new NotFoundError('Tenant', tenantId);
  return z.record(z.string(), z.unknown()).parse(row.settings);
}

function audit(request: FastifyRequest, jwt: JwtPayload, resource: string, value: object) {
  return {
    tenantId: jwt.tenantId, userId: jwt.sub, action: 'UPDATE', resource, resourceId: jwt.tenantId,
    newValue: value, ipAddress: request.ip, userAgent: request.headers['user-agent'],
  };
}

export async function registerTenantsRoutes(app: FastifyInstance, prisma: AuthPrisma): Promise<void> {
  await app.register(async (r) => {
    r.get('/tenants/me', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const tenant = await prisma.tenant.findUnique({ where: { id: jwt.tenantId } });
      if (!tenant) throw new NotFoundError('Tenant', jwt.tenantId);
      return reply.send({ success: true, data: tenant });
    });

    r.patch('/tenants/me', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
      const parsed = PatchTenantSchema.safeParse(request.body);
      if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
      const jwt = request.user as JwtPayload;
      const tenant = await prisma.$transaction(async tx => {
        const current = await lockedSettings(tx, jwt.tenantId);
        // A generic settings replacement must never clear or overwrite setup.
        const settings = parsed.data.settings && { ...parsed.data.settings };
        if (settings) {
          delete settings.onboarding;
          if (current.onboarding !== undefined) settings.onboarding = current.onboarding;
        }
        const data = {
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(settings ? { settings: settings as never } : {}),
        };
        const saved = await tx.tenant.update({ where: { id: jwt.tenantId }, data });
        await tx.auditLog.create({ data: audit(request, jwt, 'Tenant', data) });
        return saved;
      });
      return reply.send({ success: true, data: tenant });
    });

    r.route({
      method: ['GET', 'PATCH'],
      url: '/tenants/me/onboarding',
      handler: async (request, reply) => {
        const jwt = request.user as JwtPayload | undefined;
        if (!jwt?.tenantId || !jwt.sub) return reply.code(401).send({ success: false });
        const claimed = request.headers['x-tenant-id'];
        if (claimed && claimed !== jwt.tenantId) return reply.code(409).send({ success: false });
        const member = await prisma.user.findFirst({
          where: { id: jwt.sub, tenantId: jwt.tenantId, isActive: true, tenant: { isActive: true } },
          select: { id: true },
        });
        if (!member) return reply.code(401).send({ success: false });

        if (request.method === 'GET') {
          const tenant = await prisma.tenant.findUnique({ where: { id: jwt.tenantId }, select: { settings: true } });
          if (!tenant) throw new NotFoundError('Tenant', jwt.tenantId);
          return reply.header('Cache-Control', 'no-store').send({
            success: true, data: progress(z.record(z.string(), z.unknown()).parse(tenant.settings), jwt),
          });
        }

        const parsed = patch.safeParse(request.body);
        if (!parsed.success) return reply.code(400).send({ success: false, error: { message: 'Invalid setup patch' } });
        const { completed, steps: updates } = parsed.data;
        const seed = (request.query as { seed?: string }).seed === '1';
        const permissions = jwt.permissions ?? [];
        const importOnly = !seed && completed === undefined && updates?.import === true &&
          Object.keys(updates).length === 1 && checkPermission(permissions, PERMISSIONS.DATA.IMPORT);
        if (!importOnly && !checkPermission(permissions, PERMISSIONS.SETTINGS.UPDATE)) {
          return reply.code(403).send({ success: false });
        }

        const result = await prisma.$transaction(async tx => {
          const settings = await lockedSettings(tx, jwt.tenantId);
          const before = progress(settings, jwt);
          if (seed && before.initialized) return before;
          const onboarding = {
            completed: completed ?? before.completed,
            steps: { ...before.steps, ...updates },
            updatedAt: new Date().toISOString(),
          };
          await tx.tenant.update({
            where: { id: jwt.tenantId }, data: { settings: { ...settings, onboarding } as never },
          });
          await tx.auditLog.create({ data: audit(request, jwt, 'Onboarding', onboarding) });
          return { ...before, ...onboarding, initialized: true };
        });
        return reply.send({ success: true, data: result });
      },
    });
  }, { prefix: '/api/v1' });
}
