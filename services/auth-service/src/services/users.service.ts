import type { PaginatedResult } from '@nexus/shared-types';
import {
  BusinessRuleError, publishAccessState,
  ConflictError,
  NotFoundError,
} from '@nexus/service-utils';
import type { InviteUserInput, UpdateUserInput } from '@nexus/validation';
import type { Prisma } from '../../../../node_modules/.prisma/auth-client/index.js';
import type { AuthPrisma } from '../prisma.js';
import {
  createKeycloakRealmUser,
  deleteKeycloakRealmUser,
  setKeycloakRealmUserEnabled,
  setKeycloakUserPassword,
} from '../lib/keycloak-admin.js';
import { toPaginatedResult } from '@nexus/shared-types';
import { requireRoleCeiling, refreshAccess } from '../lib/role-grants.js';
import { resolveUserPermissions } from '../lib/permissions.js';
import { hashPassword } from '@nexus/security';
import { randomBytes } from 'node:crypto';

/**
 * User row with role assignments (Section 31.1 relations), with the secret
 * `passwordHash` column stripped. Every read that reaches an API response runs
 * through `stripHash` so the hash never leaves the data layer.
 *
 * NOTE: we sanitize in code rather than via Prisma query-level `omit` because
 * the auth-client is generated on Prisma 5.22 without the `omitApi` preview
 * feature — passing `omit` there throws `Unknown argument \`omit\`` at runtime.
 */
type FullUserWithRoles = Prisma.UserGetPayload<{
  include: { userRoles: { include: { role: true } } };
}>;
export type UserWithRoles = Omit<FullUserWithRoles, 'passwordHash'>;

/** Shared Prisma args: include role assignments (hash stripped afterwards). */
const SAFE_USER_ARGS = {
  include: { userRoles: { include: { role: true } } },
} as const;

/** Drop the secret `passwordHash` column from a user row before it leaves the service. */
function stripHash<T extends { passwordHash?: unknown }>(row: T): Omit<T, 'passwordHash'> {
  const { passwordHash: _passwordHash, ...safe } = row;
  return safe;
}

/**
 * Whether invites provision a LOCAL account (temp password + forced change) rather
 * than a Keycloak realm user. True when Keycloak isn't configured, or explicitly
 * forced via AUTH_LOCAL_INVITE. Local mode returns the temp password to the caller
 * (the admin conveys it / it is emailed) — Keycloak mode never exposes a password.
 */
function localInviteMode(): boolean {
  return !process.env.KEYCLOAK_URL || process.env.AUTH_LOCAL_INVITE === 'true';
}

/** Generate a policy-compliant temporary password (>=12, upper/lower/digit/symbol). */
function generateTempPassword(): string {
  return `Nx!${randomBytes(6).toString('base64url')}9aZ`;
}

/** Filters for `listUsers` (query string subset). */
export type UserListFilters = {
  search?: string;
  /** When omitted, defaults to `true` (active users only). */
  isActive?: boolean;
  roleId?: string;
};

/** Pagination + sort for `listUsers`. */
export type UserListPagination = {
  page: number;
  limit: number;
  sortDir: 'asc' | 'desc';
};

/**
 * Builds the Prisma `where` clause for tenant-scoped user lists.
 */
function buildUserListWhere(
  tenantId: string,
  filters: UserListFilters
): Prisma.UserWhereInput {
  const isActive = filters.isActive ?? true;
  const where: Prisma.UserWhereInput = {
    tenantId,
    isActive,
  };
  if (filters.roleId) {
    where.userRoles = { some: { roleId: filters.roleId } };
  }
  return where;
}

// firstName and lastName are encrypted. SQL contains on randomized ciphertext
// silently returns no names. Match decrypted, tenant-scoped projections before
// counting or paging, keeping the peer directory independent of private emails.
export async function matchingUserIds(
  directory: Pick<AuthPrisma, 'user'>, tenantId: string, scope: Prisma.UserWhereInput, search: string, includeEmail = false,
) {
  const words = search.trim().toLowerCase().split(/\s+/);
  const matches: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const rows: { id: string; firstName: string; lastName: string; email?: string }[] = await directory.user.findMany({
      where: { ...scope, tenantId },
      select: { id: true, firstName: true, lastName: true, ...(includeEmail && {email:true}) },
      orderBy: { id:'asc' }, take: 500, ...(cursor && {cursor:{id:cursor},skip:1}),
    });
    for (const row of rows) {
      const fields = [row.firstName, row.lastName, ...(includeEmail ? [row.email] : [])]
        .map(value => (value ?? '').toLowerCase());
      if (words.every(word => fields.some(value => value.includes(word)))) matches.push(row.id);
    }
    if (rows.length < 500) break;
    cursor = rows[rows.length - 1]!.id;
  }
  return matches;
}

/**
 * User management service (Section 34.1) — all business logic for `/api/v1/users`.
 */
export function createUsersService(prisma: AuthPrisma) {
  async function getUserById(tenantId: string, id: string): Promise<UserWithRoles> {
    const row = await prisma.user.findFirst({
      where: { id, tenantId },
      include: { userRoles: { where: { role: { tenantId } }, include: { role: true } } },
    });
    if (!row) {
      throw new NotFoundError('User', id);
    }
    return stripHash(row);
  }

  return {
    /**
     * Lists users for a tenant with optional filters and pagination.
     */
    async listUsers(
      tenantId: string,
      filters: UserListFilters,
      pagination: UserListPagination
    ): Promise<PaginatedResult<UserWithRoles>> {
      const where = buildUserListWhere(tenantId, filters);
      if (filters.search?.trim()) {
        where.id = { in: await matchingUserIds(prisma, tenantId, where, filters.search, true) };
      }
      const { page, limit, sortDir } = pagination;
      const [total, rows] = await Promise.all([
        prisma.user.count({ where }),
        prisma.user.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy: [{ createdAt: sortDir }, { id: sortDir }],
          ...SAFE_USER_ARGS,
        }),
      ]);
      return toPaginatedResult(rows.map(stripHash), total, page, limit);
    },

    getUserById,

    /**
     * Creates the user in Keycloak (Admin API) and persists to PostgreSQL with roles.
     */
    async inviteUser(
      tenantId: string,
      data: InviteUserInput, held: string[]
    ): Promise<UserWithRoles & { temporaryPassword?: string }> {
      const existing = await prisma.user.findFirst({
        where: { tenantId, email: data.email },
      });
      if (existing) {
        throw new ConflictError('User', 'email');
      }

      const uniqueRoleIds = [...new Set(data.roleIds)];
      const roleRows = await prisma.role.findMany({
        where: { id: { in: uniqueRoleIds }, tenantId },
      });
      if (roleRows.length !== uniqueRoleIds.length) {
        throw new NotFoundError('Role', 'invalid');
      }

      requireRoleCeiling(held, roleRows);
      // LOCAL invite path: no Keycloak. Create the account with a temporary
      // password and mustChangePassword=true so first login forces a reset.
      if (localInviteMode()) {
        const temporaryPassword = generateTempPassword();
        const passwordHash = await hashPassword(temporaryPassword);
        const user = await prisma.$transaction((tx) =>
          tx.user.create({
            data: {
              tenantId,
              email: data.email,
              firstName: data.firstName,
              lastName: data.lastName,
              keycloakId: `local:${tenantId}:${data.email}`,
              passwordHash,
              mustChangePassword: true,
              emailVerified: true,
              isActive: true,
              bookingToken: randomBytes(16).toString('hex'),
              userRoles: {
                create: uniqueRoleIds.map((roleId) => ({ role: { connect: { id: roleId } } })),
              },
            },
            ...SAFE_USER_ARGS,
          })
        );
        return { ...stripHash(user), temporaryPassword };
      }

      const keycloakId = await createKeycloakRealmUser({
        email: data.email,
        firstName: data.firstName,
        lastName: data.lastName,
        username: data.email,
      });
      try {
        return await prisma.$transaction(async (tx) => {
          return tx.user.create({
            data: {
              tenantId,
              email: data.email,
              firstName: data.firstName,
              lastName: data.lastName,
              keycloakId,
              bookingToken: randomBytes(16).toString('hex'),
              userRoles: {
                create: uniqueRoleIds.map((roleId) => ({
                  role: { connect: { id: roleId } },
                })),
              },
            },
            ...SAFE_USER_ARGS,
          });
        });
      } catch (err) {
        try {
          await deleteKeycloakRealmUser(keycloakId);
        } catch {
          /* best-effort rollback */
        }
        throw err;
      }
    },

    /**
     * Updates profile fields for a user in the tenant.
     */
    async updateUser(
      tenantId: string,
      id: string,
      data: UpdateUserInput
    ): Promise<UserWithRoles> {
      await getUserById(tenantId, id);
      const updated = await prisma.user.update({
        where: { id_tenantId: { id, tenantId } },
        data,
        ...SAFE_USER_ARGS,
      });
      return stripHash(updated);
    },

    /**
     * Admin-triggered password reset. Generates a policy-compliant temporary
     * password, forces a change on next login, and invalidates existing
     * sessions so the old password stops working immediately. The temp password
     * is returned to the admin to convey to the user (both local and Keycloak
     * modes) — matching the invite flow's contract.
     */
    async adminResetPassword(
      tenantId: string,
      id: string,
      actorUserId: string
    ): Promise<{ temporaryPassword: string }> {
      if (id === actorUserId) {
        throw new BusinessRuleError('Use "Change password" to reset your own password');
      }
      const row = await prisma.user.findFirst({ where: { id, tenantId } });
      if (!row) {
        throw new NotFoundError('User', id);
      }
      const temporaryPassword = generateTempPassword();

      const local = localInviteMode() || row.keycloakId.startsWith('local:');
      const passwordHash = local ? await hashPassword(temporaryPassword) : undefined;
      if (!local) await setKeycloakUserPassword(row.keycloakId, temporaryPassword, true);
      const member = await prisma.$transaction(async tx => {
        const updated = await tx.user.update({
          where:{id_tenantId:{id,tenantId}},
          data:{...(local ? {passwordHash,mustChangePassword:true}:{}),accessVersion:{increment:1}},
          select:{accessVersion:true,isActive:true},
        });
        await tx.session.deleteMany({where:{userId:id}});
        return updated;
      });
      await publishAccessState({tenantId,sub:id,accessVersion:member.accessVersion},member.isActive,true).catch(()=>undefined);
      return { temporaryPassword };
    },

    /**
     * Soft-deactivates the user, clears sessions, and disables the account in Keycloak.
     */
    async deactivateUser(
      tenantId: string,
      id: string,
      actorUserId: string
    ): Promise<void> {
      if (id === actorUserId) {
        throw new BusinessRuleError('Cannot deactivate yourself');
      }
      const row = await prisma.user.findFirst({
        where: { id, tenantId },
      });
      if (!row) {
        throw new NotFoundError('User', id);
      }
      const external = !/^(local|pending):/.test(row.keycloakId);
      // Commit local suspension first. A remote identity outage cannot leave a
      // usable refresh token or block the local administrator's decision.
      const version = await prisma.$transaction(async tx => {
        const member = await tx.user.update({
          where: { id_tenantId: { id, tenantId } },
          data: { isActive: false, accessVersion: { increment: 1 }, identitySyncPending: external },
          select: {accessVersion:true},
        });
        await tx.session.deleteMany({ where: { userId: id } });
        await tx.auditLog.create({data:{tenantId,userId:actorUserId,action:'SUSPEND',resource:'User',resourceId:id,
          oldValue:{person:[row.firstName,row.lastName].join(' ').trim(),isActive:row.isActive},
          newValue:{isActive:false,identitySyncPending:external}}});
        return member.accessVersion;
      });
      await publishAccessState({tenantId,sub:id,accessVersion:version},false,true).catch(() => undefined);
      if (!external) return;
      try {
        await setKeycloakRealmUserEnabled(row.keycloakId, false);
      } catch {
        // Durable retry via the inactive users view, including after a restart.
        return;
      }
      await prisma.$transaction(async tx => {
        const applied = await tx.user.updateMany({
          where:{id,tenantId,isActive:false,accessVersion:version},
          data:{identitySyncPending:false},
        });
        if (applied.count) await tx.auditLog.create({data:{tenantId,userId:actorUserId,action:'IDENTITY_SYNCED',resource:'User',resourceId:id,newValue:{enabled:false}}});
      });
    },

    async activateUser(tenantId:string,id:string,actorUserId:string) {
      const row = await getUserById(tenantId,id);
      if (row.identitySyncPending) throw new BusinessRuleError('Retry identity synchronization before reactivation.');
      if (row.isActive) return row;
      if (!/^(local|pending):/.test(row.keycloakId)) await setKeycloakRealmUserEnabled(row.keycloakId,true);
      const updated = await prisma.$transaction(async tx=>{
        const member = await tx.user.update({
          where:{id_tenantId:{id,tenantId},accessVersion:row.accessVersion,isActive:false},
          data:{isActive:true,accessVersion:{increment:1}},
          ...SAFE_USER_ARGS,
        });
        await tx.auditLog.create({data:{tenantId,userId:actorUserId,action:'ACTIVATE',resource:'User',resourceId:id,
          oldValue:{person:[row.firstName,row.lastName].join(' ').trim(),isActive:false},newValue:{isActive:true}}});
        return member;
      });
      await publishAccessState({tenantId,sub:id,accessVersion:updated.accessVersion},true,true).catch(()=>undefined);
      return stripHash(updated);
    },

    /**
     * Replaces role assignments for a user (all role ids must belong to the tenant).
     */
    async assignRoles(tenantId: string, userId: string, roleIds: string[], held:string[]) {
      const target = await getUserById(tenantId, userId);
      requireRoleCeiling(held, target.userRoles.map(r => r.role));
      const uniqueRoleIds = [...new Set(roleIds)];
      const roleRows = await prisma.role.findMany({
        where: { id: { in: uniqueRoleIds }, tenantId },
      });
      if (roleRows.length !== uniqueRoleIds.length) {
        throw new NotFoundError('Role', 'invalid');
      }
      requireRoleCeiling(held, roleRows);
      const existingRoles = await prisma.userRole.findMany({
        where: { userId, user: { tenantId } },
        select: { id: true },
      });
      // Callback form: on the tenant-scoped client an array of delegate calls
      // commits each element before the batch is rejected, which here would strip
      // every role and then throw on the re-grant (A10).
      const member = await prisma.$transaction(async (tx) => {
        const updated = await tx.user.update({
          where:{id:userId,tenantId,accessVersion:target.accessVersion},
          data:{accessVersion:{increment:1}},
          select:{id:true,accessVersion:true,isActive:true},
        });
        await tx.userRole.deleteMany({ where: { id: { in: existingRoles.map((r) => r.id) } } });
        await tx.userRole.createMany({
          data: uniqueRoleIds.map((roleId) => ({ userId, roleId })),
        });
        return updated;
      });
      await refreshAccess(tenantId,[member]);
      const person = [target.firstName,target.lastName].join(' ').trim();
      return {
        oldValue:{person,roles:target.userRoles.map(link=>link.role.name)},
        newValue:{person,roles:roleRows.map(role=>role.name)},
      };
    },

    /**
     * Returns merged permission strings for the user’s roles.
     */
    async getUserPermissions(tenantId: string, userId: string): Promise<string[]> {
      const row = await prisma.user.findFirst({
        where: { id: userId, tenantId },
        select: { userRoles: { where: { role: { tenantId } }, select: { role: {
          select: { name: true, permissions: true },
        } } } },
      });
      if (!row) {
        throw new NotFoundError('User', userId);
      }
      const { permissions } = resolveUserPermissions(
        row.userRoles.map((ur) => ur.role as { name: string; permissions: unknown })
      );
      return permissions;
    },
  };
}

export type UsersService = ReturnType<typeof createUsersService>;
