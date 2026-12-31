import { canGrant, permissionCatalog, refreshAccess, requireRoleCeiling, validateCustomRole } from '../lib/role-grants.js';
import { resolveUserPermissions } from '../lib/permissions.js';
import type { FastifyInstance } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import {
  BusinessRuleError,
  NotFoundError,
  PERMISSIONS,
  requirePermission,
  ROLE_PERMISSIONS,
  ValidationError,
} from '@nexus/service-utils';
import { CreateRoleSchema, IdParamSchema, PaginationSchema, UpdateRoleSchema } from '@nexus/validation';
import type { AuthPrisma } from '../prisma.js';
import type { UnifiedAuditLogger } from '../lib/unified-audit.js';
import { toPaginatedResult } from '@nexus/shared-types';

// These routes administer tenant-wide objects. A legacy :own/:team suffix
// must never open a tenant-wide action.
const requireRolePermission = (grant: typeof PERMISSIONS.ROLES[keyof typeof PERMISSIONS.ROLES]) =>
  requirePermission(grant + ':all');

/**
 * Registers `/api/v1/roles/*` routes (Section 34.1).
 */
export async function registerRolesRoutes(
  app: FastifyInstance,
  prisma: AuthPrisma,
  unifiedAudit: UnifiedAuditLogger
): Promise<void> {
  await app.register(
    async (r) => {
      r.get(
        '/roles/permissions/matrix',
        { preHandler: requireRolePermission(PERMISSIONS.ROLES.READ) },
        async (request, reply) => {
          const held = (request.user as JwtPayload).permissions ?? [];
          return reply.send({
            success: true,
            data: {
              permissions: permissionCatalog,
              grantablePermissions: permissionCatalog.filter(grant => canGrant(held, grant)),
              builtInRolePermissions: ROLE_PERMISSIONS,
            },
          });
        }
      );

      r.get('/roles', { preHandler: requireRolePermission(PERMISSIONS.ROLES.READ) }, async (request, reply) => {
        const q = PaginationSchema.parse(request.query);
        const jwt = request.user as JwtPayload;
        const where = { tenantId: jwt.tenantId };
        const [total, rows] = await Promise.all([
          prisma.role.count({ where }),
          prisma.role.findMany({
            where,
            skip: (q.page - 1) * q.limit,
            take: q.limit,
            orderBy: { name: 'asc' },
          }),
        ]);
        return reply.send({
          success: true,
          data: toPaginatedResult(rows.map(role => {
            const permissions = resolveUserPermissions([role]).permissions;
            const withinAuthority = !role.isSystem && permissions.every(grant => canGrant(jwt.permissions ?? [], grant));
            return { ...role, permissions, withinAuthority };
          }), total, q.page, q.limit),
        });
      });

      r.post('/roles', { preHandler: requireRolePermission(PERMISSIONS.ROLES.CREATE) }, async (request, reply) => {
        const parsed = CreateRoleSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid body', parsed.error.flatten());
        }
        const jwt = request.user as JwtPayload;
        validateCustomRole(jwt.permissions ?? [], parsed.data);
        const role = await prisma.role.create({
          data: {
            tenantId: jwt.tenantId,
            name: parsed.data.name,
            description: parsed.data.description,
            permissions: parsed.data.permissions,
          },
        });
        await prisma.auditLog.create({
          data: {
            tenantId: jwt.tenantId,
            userId: jwt.sub,
            action: 'CREATE',
            resource: 'Role',
            resourceId: role.id,
            newValue: parsed.data as object,
            ipAddress: request.ip,
            userAgent: request.headers['user-agent'],
          },
        });
        void unifiedAudit.log({
          tenantId: jwt.tenantId,
          actorId: jwt.sub,
          action: 'CREATE',
          resource: 'Role',
          resourceId: role.id,
          metadata: { newValue: parsed.data },
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
        });
        return reply.code(201).send({ success: true, data: role });
      });

      r.get('/roles/:id', { preHandler: requireRolePermission(PERMISSIONS.ROLES.READ) }, async (request, reply) => {
        const { id } = IdParamSchema.parse(request.params);
        const jwt = request.user as JwtPayload;
        const row = await prisma.role.findUnique({ where: { id, tenantId: jwt.tenantId } });
        if (!row) throw new NotFoundError('Role', id);
        return reply.send({ success: true, data: { ...row, permissions: resolveUserPermissions([row]).permissions } });
      });

      r.patch('/roles/:id', { preHandler: requireRolePermission(PERMISSIONS.ROLES.UPDATE) }, async (request, reply) => {
        const { id } = IdParamSchema.parse(request.params);
        const parsed = UpdateRoleSchema.safeParse(request.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid body', parsed.error.flatten());
        }
        const jwt = request.user as JwtPayload;
        const existing = await prisma.role.findUnique({ where: { id, tenantId: jwt.tenantId } });
        if (!existing) throw new NotFoundError('Role', id);
        if (existing.isSystem) {
          throw new BusinessRuleError('Cannot modify system role');
        }
        requireRoleCeiling(jwt.permissions ?? [], [existing]);
        validateCustomRole(jwt.permissions ?? [], parsed.data);
        const {role, affected} = await prisma.$transaction(async tx => {
          const role = await tx.role.update({
            where: { id, tenantId: jwt.tenantId, isSystem: false, updatedAt: existing.updatedAt },
            data: parsed.data,
          });
          const where = {tenantId: jwt.tenantId, userRoles: {some:{roleId:id}}};
          const changed = parsed.data.permissions !== undefined || parsed.data.name !== undefined;
          if (!changed) return {role,affected:[]};
          await tx.user.updateMany({where, data:{accessVersion:{increment:1}}});
          const affected = await tx.user.findMany({where,select:{id:true,accessVersion:true,isActive:true}});
          return {role,affected};
        });
        await refreshAccess(jwt.tenantId, affected);
        await prisma.auditLog.create({
          data: {
            tenantId: jwt.tenantId,
            userId: jwt.sub,
            action: 'UPDATE',
            resource: 'Role',
            resourceId: id,
            oldValue: { name: existing.name, description: existing.description, permissions: existing.permissions },
            newValue: { name: role.name, description: role.description, permissions: role.permissions },
            ipAddress: request.ip,
            userAgent: request.headers['user-agent'],
          },
        });
        void unifiedAudit.log({
          tenantId: jwt.tenantId,
          actorId: jwt.sub,
          action: 'UPDATE',
          resource: 'Role',
          resourceId: id,
          metadata: { newValue: parsed.data },
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
        });
        return reply.send({ success: true, data: role });
      });

      r.delete('/roles/:id', { preHandler: requireRolePermission(PERMISSIONS.ROLES.DELETE) }, async (request, reply) => {
        const { id } = IdParamSchema.parse(request.params);
        const jwt = request.user as JwtPayload;
        const existing = await prisma.role.findUnique({ where: { id, tenantId: jwt.tenantId } });
        if (!existing) throw new NotFoundError('Role', id);
        if (existing.isSystem) {
          throw new BusinessRuleError('Cannot delete system role');
        }
        requireRoleCeiling(jwt.permissions ?? [], [existing]);
        const pending = await prisma.invitation.count({
          where:{tenantId:jwt.tenantId,roleIds:{has:id},acceptedAt:null,revokedAt:null,expiresAt:{gt:new Date()}},
        });
        if (pending) throw new BusinessRuleError('Reassign or revoke outstanding invitations before deleting this role.');
        const deleted = await prisma.role.deleteMany({
          where: { id, tenantId: jwt.tenantId, isSystem:false, updatedAt: existing.updatedAt, userRoles:{none:{}} },
        });
        if (deleted.count !== 1) throw new BusinessRuleError('Reassign all members before deleting this role.');
        await prisma.auditLog.create({
          data: {
            tenantId: jwt.tenantId,
            userId: jwt.sub,
            action: 'DELETE',
            resource: 'Role',
            resourceId: id,
            oldValue: {name:existing.name,description:existing.description,permissions:existing.permissions},
            ipAddress: request.ip,
            userAgent: request.headers['user-agent'],
          },
        });
        void unifiedAudit.log({
          tenantId: jwt.tenantId,
          actorId: jwt.sub,
          action: 'DELETE',
          resource: 'Role',
          resourceId: id,
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'],
        });
        return reply.send({ success: true, data: { id } });
      });
    },
    { prefix: '/api/v1' }
  );
}
