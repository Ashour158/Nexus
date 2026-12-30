import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { DirectoryUserId, DirectoryUserParam } from '../lib/directory-user-id.js';
import { validTimeZone } from '../lib/time-zone.js';
import { resolveUserPermissions } from '../lib/permissions.js';
import { ForbiddenError, checkPermission, PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import {
  AssignRolesSchema,
  InviteUserSchema,
  UpdateUserSchema,
  UserListQuerySchema,
} from '@nexus/validation';
import type { AuthPrisma } from '../prisma.js';
import type { UnifiedAuditLogger } from '../lib/unified-audit.js';
import { createUsersService, matchingUserIds } from '../services/users.service.js';
import { rawLookupClientForRoutes } from '../lib/raw-lookup-client.js';
import { hashToken } from '../lib/crypto-utils.js';

/**
 * Registers `/api/v1/users/*` (Section 34.1) using the users service layer.
 */
export async function registerUsersRoutes(
  app: FastifyInstance,
  prisma: AuthPrisma,
  unifiedAudit: UnifiedAuditLogger
): Promise<void> {
  const users = createUsersService(prisma);

  await app.register(
    async (r) => {
      // Authenticated, tenant-only display names for owner pickers. This is not
      // permission to administer users or reassign a record.
      r.get('/me/directory', async (request, reply) => {
        const { tenantId, sub, permissions } = request.user as JwtPayload;
        if (!tenantId || !sub) return reply.code(401).send({ success: false });
        const { page, limit, search, userId, forContact, forApproval, forLead, forTicket, forDeal, forTask, forMeeting } = UserListQuerySchema.extend({ forMeeting:z.literal('true').optional(), forContact:z.literal('true').optional(), forDeal:z.literal('true').optional(),forTask:z.literal('true').optional(), forTicket: z.literal('true').optional(), forLead: z.literal('true').optional(), forApproval: z.literal('true').optional(), userId: DirectoryUserId.optional() }).parse(request.query);
        if (forMeeting && !meetingAccess.some(key => checkPermission(permissions ?? [], key))) {
          return reply.code(403).send({ success: false });
        }
        const scope = { tenantId, isActive: true, ...(forMeeting && eligibleStaff(tenantId)), ...(userId ? { id: userId } : {}) };
        const where = search?.trim()
          ? { ...scope, id: { in: await matchingUserIds(prisma, tenantId, scope, search) } }
          : scope;
        if ([forContact, forApproval, forLead, forTicket, forDeal, forTask].filter(Boolean).length > 1) {
          return reply.code(400).send({ success: false });
        }
        if (forTicket) {
          if (!checkPermission(permissions ?? [], PERMISSIONS.TICKETS.ASSIGN)) {
            return reply.code(403).send({ success: false });
          }
          // Page eligible members in SQL, including people whose read and
          // update grants are split across two local roles.
          const roles = await prisma.role.findMany({
            where: { tenantId }, select: { id: true, name: true, permissions: true },
          });
          const eligible = {
            ...where,
            AND: [PERMISSIONS.TICKETS.READ, PERMISSIONS.TICKETS.UPDATE].map(permission => ({
              userRoles: { some: { roleId: { in: roles.filter(role =>
                checkPermission(resolveUserPermissions([role]).permissions, permission)
              ).map(role => role.id) } } },
            })),
          };
          const [rows, total] = await Promise.all([
            prisma.user.findMany({
              where: eligible,
              orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
              skip: (page - 1) * limit, take: limit,
              select: { id: true, firstName: true, lastName: true, isActive: true,
                profile: { select: { tenantId: true, department: true, jobTitle: true } } },
            }),
            prisma.user.count({ where: eligible }),
          ]);
          const data = rows.map(({ id, firstName, lastName, isActive, profile }) => ({
            id, firstName, lastName, isActive,
            directoryLabel: profile?.tenantId === tenantId
              ? [profile.department, profile.jobTitle].filter(Boolean).join(' / ') : '',
          }));
          return reply.send({ success: true, data: { data, total, page, limit, totalPages: Math.ceil(total / limit) } });
        }
        const directoryEntry = (user: { id: string; firstName: string; lastName: string; isActive: boolean;
          profile?: { tenantId: string; department: string | null; jobTitle: string | null } | null }) => ({
          id: user.id, firstName: user.firstName, lastName: user.lastName, isActive: user.isActive,
          ...(user.profile?.tenantId === tenantId && { directoryLabel: [user.profile.department, user.profile.jobTitle].filter(Boolean).join(' / ') }),
        });
        if (forContact || forApproval || forLead || forDeal || forTask) {
          const resource = forContact ? PERMISSIONS.CONTACTS : forDeal ? PERMISSIONS.DEALS : forTask ? PERMISSIONS.ACTIVITIES : PERMISSIONS.LEADS;
          if ((forContact || forTask || forDeal) && ![resource.CREATE,resource.UPDATE,PERMISSIONS.SETTINGS.UPDATE].some(
            p => checkPermission(permissions ?? [],p))) return reply.code(403).send({success:false});
          if (forLead && ![PERMISSIONS.LEADS.CREATE, PERMISSIONS.LEADS.UPDATE, PERMISSIONS.SETTINGS.READ, PERMISSIONS.SETTINGS.UPDATE]
            .some(permission => checkPermission(permissions ?? [], permission))) return reply.code(403).send({ success: false });
          if (forApproval && !checkPermission(permissions ?? [], PERMISSIONS.APPROVALS.DELEGATE)) return reply.code(403).send({ success: false });
          const candidates = await prisma.user.findMany({
            where, orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
            select: { id: true, firstName: true, lastName: true, isActive: true,
              profile: { select: { tenantId: true, department: true, jobTitle: true } },
              userRoles: { select: { role: { select: { tenantId: true, name: true, permissions: true } } } } },
          });
          const eligible = candidates.filter(user => {
            const grants = resolveUserPermissions(user.userRoles.map(link => link.role).filter(role => role.tenantId === tenantId)).permissions;
            return !forApproval
              ? checkPermission(grants, resource.READ) && checkPermission(grants, resource.UPDATE)
              : checkPermission(grants, PERMISSIONS.APPROVALS.DECIDE);
          }).map(directoryEntry);
          const total = eligible.length;
          return reply.send({ success: true, data: { data: eligible.slice((page-1)*limit, page*limit), total, page, limit, totalPages: Math.ceil(total / limit) } });
        }
        const [rows, total] = await Promise.all([
          prisma.user.findMany({
            where, select: { id: true, firstName: true, lastName: true, isActive: true,
              profile: { select: { tenantId: true, department: true, jobTitle: true } } },
            orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
            skip: (page - 1) * limit, take: limit,
          }),
          prisma.user.count({ where }),
        ]);
        return reply.send({ success: true, data: { data: rows.map(directoryEntry), total, page, limit, totalPages: Math.ceil(total / limit) } });
      });

      // Meeting organizers may resolve selected recipients, never the admin
      // directory. Do not include addresses or role membership in the picker.
      const meetingAccess = [PERMISSIONS.ACTIVITIES.CREATE, PERMISSIONS.ACTIVITIES.UPDATE];
      const eligibleStaff = (tenantId: string) => ({
        tenantId, isActive: true, emailVerified: true, identitySyncPending: false,
      });
      r.get('/me/meeting-groups', async (request, reply) => {
        const { tenantId, sub, permissions } = request.user as JwtPayload;
        if (!tenantId || !sub) return reply.code(401).send({ success: false });
        if (!meetingAccess.some(key => checkPermission(permissions ?? [], key))) return reply.code(403).send({ success: false });
        const groups = await prisma.role.findMany({
          where: { tenantId, userRoles: { some: { user: eligibleStaff(tenantId) } } },
          select: { id: true, name: true }, orderBy: { name: 'asc' },
        });
        return reply.header('Cache-Control','private, no-store').send({ success: true, data: groups });
      });
      r.post('/me/meeting-recipients', async (request, reply) => {
        const { tenantId, sub, permissions } = request.user as JwtPayload;
        if (!tenantId || !sub) return reply.code(401).send({ success: false });
        if (!meetingAccess.some(key => checkPermission(permissions ?? [], key))) return reply.code(403).send({ success: false });
        const choice = z.object({ kind: z.enum(['person', 'group']), id: z.string().trim().min(1).max(128) }).strict().safeParse(request.body);
        if (!choice.success) return reply.code(422).send({ success: false, error: { message: 'Choose a coworker or a group.' } });
        const { kind, id } = choice.data;
        const rows = await prisma.user.findMany({
          where: { ...eligibleStaff(tenantId), ...(kind === 'person' ? { id } :
            { userRoles: { some: { roleId: id, role: { tenantId } } } }) },
          select: { email: true }, take: 501,
        });
        if (!rows.length || rows.length > 500) return reply.code(422).send({ success: false, error: {
          message: rows.length ? 'This group has more than 500 recipients. Choose a smaller group.' : 'No eligible recipients. Refresh and choose again.',
        } });
        return reply.header('Cache-Control','private, no-store').send({ success: true,
          data: [...new Set(rows.map(row => row.email.trim().toLowerCase()))] });
      });

      r.get(
        '/users',
        { preHandler: requirePermission(PERMISSIONS.USERS.READ) },
        async (request, reply) => {
          const q = UserListQuerySchema.parse(request.query);
          const jwt = request.user as JwtPayload;
          const { page, limit, sortDir, search, isActive, roleId } = q;
          const result = await users.listUsers(
            jwt.tenantId,
            { search, isActive, roleId },
            { page, limit, sortDir }
          );
          return reply.send({ success: true, data: result });
        }
      );

      r.post(
        '/users/invite',
        { preHandler: requirePermission(PERMISSIONS.USERS.INVITE) },
        async (request, reply) => {
          const parsed = InviteUserSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const created = await users.inviteUser(jwt.tenantId, parsed.data, jwt.permissions ?? []);
          await prisma.auditLog.create({
            data: {
              tenantId: jwt.tenantId,
              userId: jwt.sub,
              action: 'CREATE',
              resource: 'User',
              resourceId: created.id,
              newValue: { email: created.email },
              ipAddress: request.ip,
              userAgent: request.headers['user-agent'],
            },
          });
          return reply.code(201).send({ success: true, data: created });
        }
      );

      // NOTE: GET /users/:id/permissions is registered in permissions.routes.ts
      // Keep a single registration for the current membership lookup.

      r.patch(
        '/users/:id/roles',
        { preHandler: requirePermission(PERMISSIONS.USERS.MANAGE_ROLES) },
        async (request, reply) => {
          const { id } = DirectoryUserParam.parse(request.params);
          const parsed = AssignRolesSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          if (id === jwt.sub) throw new ForbiddenError('a separate administrator to change your own roles');
          const changes = await users.assignRoles(jwt.tenantId, id, parsed.data.roleIds, jwt.permissions ?? []);
          const row = await users.getUserById(jwt.tenantId, id);
          await prisma.auditLog.create({
            data: {
              tenantId: jwt.tenantId,
              userId: jwt.sub,
              action: 'UPDATE',
              resource: 'UserRoles',
              resourceId: id,
              ...changes,
              ipAddress: request.ip,
              userAgent: request.headers['user-agent'],
            },
          });
          void unifiedAudit.log({
            tenantId: jwt.tenantId,
            actorId: jwt.sub,
            action: 'UPDATE',
            resource: 'UserRoles',
            resourceId: id,
            metadata: changes,
            ipAddress: request.ip,
            userAgent: request.headers['user-agent'],
          });
          return reply.send({ success: true, data: row });
        }
      );

      r.get(
        '/users/:slug/availability',
        async (request, reply) => {
          const { slug } = request.params as { slug: string };
          // Public route. Exact equality on a slug that carries no personal data,
          // through a SECURITY DEFINER function whose projection is the contract:
          // id, tenantId, firstName, timezone.
          //
          // This used to match `OR: [{ id: slug }, { email: { startsWith } }]` and
          // return email and lastName, so an unauthenticated caller controlled a
          // prefix match on the email column and read the addresses back. It also
          // ran on the tenant-scoped client with no scope entered, which throws, so
          // the route answered 500 in production while its own test - which hands it
          // a plain fake - passed.
          const rows = await rawLookupClientForRoutes(prisma).$queryRaw<
            Array<{ id: string; tenantId: string; firstName: string; timezone: string }>
          >`SELECT id, "tenantId", "firstName", timezone FROM public_rep_by_slug(${slug})`;
          const user = rows[0];
          if (!user) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Rep not found', requestId: request.id } });
          const slots: string[] = [];
          const cursor = new Date();
          cursor.setHours(9, 0, 0, 0);
          for (let day = 1; day <= 14; day += 1) {
            const base = new Date(cursor.getTime() + day * 24 * 60 * 60 * 1000);
            if (base.getDay() === 0 || base.getDay() === 6) continue;
            for (const hour of [9, 10, 11, 13, 14, 15, 16]) {
              const slot = new Date(base);
              slot.setHours(hour, 0, 0, 0);
              slots.push(slot.toISOString());
            }
          }
          return reply.send({
            success: true,
            data: {
              rep: user,
              slots,
            },
          });
        }
      );

      r.get(
        '/users/:id',
        { preHandler: requirePermission(PERMISSIONS.USERS.READ) },
        async (request, reply) => {
          const { id } = DirectoryUserParam.parse(request.params);
          const jwt = request.user as JwtPayload;
          const { keycloakId: _providerId, bookingToken: _booking, ...row } =
            await users.getUserById(jwt.tenantId, id);
          return reply.send({ success: true, data: row });
        }
      );

      r.patch(
        '/users/:id',
        { preHandler: requirePermission(PERMISSIONS.USERS.UPDATE) },
        async (request, reply) => {
          const { id } = DirectoryUserParam.parse(request.params);
          if (z.object({isActive:z.literal(true)}).strict().safeParse(request.body).success) {
            const actor = request.user as JwtPayload;
            return reply.send({success:true,data:await users.activateUser(actor.tenantId,id,actor.sub)});
          }
          const parsed = UpdateUserSchema.extend({
            timezone:z.string().max(64).refine(validTimeZone, 'Unknown time zone').optional(),
          }).strict().safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const previous = await users.getUserById(jwt.tenantId,id);
          const before = Object.fromEntries(Object.keys(parsed.data).map(key => [key, previous[key as keyof typeof previous] ?? null]));
          const updated = await users.updateUser(jwt.tenantId, id, parsed.data);
          await prisma.auditLog.create({
            data: {
              tenantId: jwt.tenantId,
              userId: jwt.sub,
              action: 'UPDATE',
              resource: 'User',
              resourceId: id,
              oldValue: {person:[previous.firstName, previous.lastName].join(' ').trim(), ...before},
              newValue: {person:[updated.firstName, updated.lastName].join(' ').trim(), ...parsed.data},
              ipAddress: request.ip,
              userAgent: request.headers['user-agent'],
            },
          });
          return reply.send({ success: true, data: updated });
        }
      );

      r.delete(
        '/users/:id',
        { preHandler: requirePermission(PERMISSIONS.USERS.DELETE) },
        async (request, reply) => {
          const { id } = DirectoryUserParam.parse(request.params);
          const jwt = request.user as JwtPayload;
          await users.deactivateUser(jwt.tenantId, id, jwt.sub);
          const member = await users.getUserById(jwt.tenantId,id);
          return reply.send({success:true,data:{id,deactivated:true,identitySyncPending:member.identitySyncPending}});
        }
      );

      r.post(
        '/users/:id/reset-password',
        { preHandler: requirePermission(PERMISSIONS.USERS.UPDATE) },
        async (request, reply) => {
          const { id } = DirectoryUserParam.parse(request.params);
          const jwt = request.user as JwtPayload;
          const { temporaryPassword } = await users.adminResetPassword(jwt.tenantId, id, jwt.sub);
          await prisma.auditLog.create({
            data: {
              tenantId: jwt.tenantId,
              userId: jwt.sub,
              action: 'UPDATE',
              resource: 'User',
              resourceId: id,
              newValue: { passwordReset: true } as object,
              ipAddress: request.ip,
              userAgent: request.headers['user-agent'],
            },
          });
          return reply.send({ success: true, data: { id, temporaryPassword } });
        }
      );
    },
    { prefix: '/api/v1' }
  );

  // Public booking token validation (used by CRM scheduler)
  app.get('/api/v1/users/by-booking-token/:token', async (request, reply) => {
    const { token } = z.object({ token: z.string().min(1) }).parse(request.params);
    // The token is a bearer credential, so the value is hashed here and the function
    // compares hashes; the plaintext never reaches the database as a value. The
    // projection is the two fields its one consumer (the CRM scheduler) reads.
    const rows = await rawLookupClientForRoutes(prisma).$queryRaw<
      Array<{ id: string; tenantId: string }>
    >`SELECT id, "tenantId" FROM public_booking_by_token(${hashToken(token)})`;
    const user = rows[0];
    if (!user) {
      return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Invalid booking token', requestId: request.id } });
    }
    return reply.send({ success: true, data: user });
  });
}
