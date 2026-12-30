import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { checkPermission, NotFoundError, PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import { PatchTenantSchema } from '@nexus/validation';
import type { AuthPrisma } from '../prisma.js';

const term = z.string().trim().min(1).max(80);
const branding = z.object({
  workspaceName: term, accentColor: z.string().regex(/^#[0-9a-f]{6}$/i),
  logoUrl: z.string().max(1024).refine(v => !v || /^https:\/\//i.test(v)),
  termLeads: term, termAccounts: term, termContacts: term, termDeals: term, termQuotes: term, termTickets: term,
}).partial().strict();
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const workspace = z.object({
  defaultCurrency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/),
  fromEmail: z.string().max(254).email(),
  businessHoursStart: clock, businessHoursEnd: clock,
  businessTimezone: z.string().max(64).refine(zone => {
    try { new Intl.DateTimeFormat('en', { timeZone: zone }); return zone.length > 0; }
    catch { return false; }
  }),
  dataRetentionDays: z.number().int().min(1).max(3650),
  customization: branding,
}).partial().strict();
const workspaceRecord = workspace.extend({
  updatedAt: z.string().optional(), updatedBy: z.string().optional(), revision: z.number().int().optional(),
});

const steps = z.object({
  profile: z.boolean(), pipeline: z.boolean(), team: z.boolean(), import: z.boolean(), done: z.boolean(),
}).partial().strict();

const patch = z.object({ dismiss: z.literal(true).optional(), completed: z.boolean().optional(), steps: steps.optional() }).strict()
  .refine(body => body.dismiss || body.completed !== undefined || Object.keys(body.steps ?? {}).length > 0);
const stored = z.object({ completed: z.boolean(), steps, updatedAt: z.string().datetime() }).strict();
const empty = { completed: false, steps: {}, updatedAt: new Date(0).toISOString() };

function progress(settings: Record<string, unknown>, jwt: JwtPayload) {
  const initialized = settings.onboarding !== undefined;
  return {
    ...(initialized ? stored.parse(settings.onboarding) : empty),
    ...(Array.isArray(settings.setupDismissals) && settings.setupDismissals.includes(jwt.sub) && { dismissed: true }),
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

    // A fresh tab has the HttpOnly cookie but no tab-local identity. Return
    // only display and UI gating fields from the authenticated membership.
    r.get('/me/session-context', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const jwt = request.user as JwtPayload;
      if (!jwt?.tenantId || !jwt.sub) return reply.code(401).send({ success: false });
      const member = await prisma.user.findFirst({
        where: { id: jwt.sub, tenantId: jwt.tenantId, isActive: true, tenant: { isActive: true } },
        select: { id: true, email: true, firstName: true, lastName: true },
      });
      if (!member) return reply.code(403).send({ success: false });
      return reply.send({ data: {
        userId: member.id, tenantId: jwt.tenantId, email: member.email,
        firstName: member.firstName, lastName: member.lastName,
        roles: jwt.roles ?? [], permissions: jwt.permissions ?? [],
      } });
    });

    // The navigation endpoint exposes names only. Never return the tenant's full settings to members.
    r.get('/me/workspace-navigation', async (request, reply) => {
      const jwt = request.user as JwtPayload;
      if (!jwt?.tenantId || !jwt.sub) return reply.code(401).send({ success: false });
      const member = await prisma.user.findFirst({
        where: { id: jwt.sub, tenantId: jwt.tenantId, isActive: true, tenant: { isActive: true } },
        select: { id: true },
      });
      if (!member) return reply.code(403).send({ success: false });
      const row = await prisma.tenant.findUnique({ where: { id: jwt.tenantId }, select: { settings: true } });
      const data = workspaceRecord.parse((row?.settings as Record<string, unknown>)?.workspace ?? {});
      return reply.header('Cache-Control', 'no-store').send({ data: data.customization ?? {} });
    });
    r.get('/tenants/me/workspace', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const row = await prisma.tenant.findUnique({ where: { id: jwt.tenantId }, select: { settings: true } });
      if (!row) throw new NotFoundError('Tenant', jwt.tenantId);
      const data = workspaceRecord.parse((row.settings as Record<string, unknown>)?.workspace ?? {});
      return reply.header('Cache-Control', 'no-store').send({ data });
    });
    r.patch('/tenants/me/workspace', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
      const jwt = request.user as JwtPayload;
      const input = workspace.extend({ revision: z.number().int().nonnegative().optional() }).safeParse(request.body);
      if (!input.success) throw new ValidationError('Invalid workspace settings', input.error.flatten());
      const data = await prisma.$transaction(async tx => {
        const settings = await lockedSettings(tx, jwt.tenantId);
        const previous = workspaceRecord.parse(settings.workspace ?? {});
        const revision = previous.revision ?? 0;
        if (input.data.revision !== undefined && input.data.revision !== revision) return null;
        const next = { ...previous, ...input.data,
          ...(input.data.customization && { customization: { ...previous.customization, ...input.data.customization } }),
          updatedAt: new Date().toISOString(), updatedBy: jwt.sub, revision: revision + 1 };
        await tx.tenant.update({ where: { id: jwt.tenantId }, data: { settings: { ...settings, workspace: next } as never } });
        await tx.auditLog.create({ data: { ...audit(request, jwt, 'WorkspaceSettings', next), oldValue: previous } });
        return next;
      });
      if (!data) return reply.code(409).send({ error: 'Settings changed. Reload before saving.' });
      return reply.send({ success: true, data });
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
          delete settings.workspaceKind;
          if (current.workspaceKind !== undefined) settings.workspaceKind = current.workspaceKind;
          delete settings.workspace;
          if (current.workspace !== undefined) settings.workspace = current.workspace;
          delete settings.setupDismissals;
          if (current.setupDismissals !== undefined) settings.setupDismissals = current.setupDismissals;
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
          if (parsed.data.dismiss) {
            const previous = Array.isArray(settings.setupDismissals) ? settings.setupDismissals : [];
            if (!previous.includes(jwt.sub)) {
              await tx.tenant.update({
                where: { id: jwt.tenantId },
                data: { settings: { ...settings, setupDismissals: [...previous, jwt.sub] } as never },
              });
              await tx.auditLog.create({ data: audit(request, jwt, 'Setup dismissed', { dismissed: true }) });
            }
            return { ...before, dismissed: true };
          }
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
