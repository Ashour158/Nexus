import { publicOrigin } from '../lib/public-origin.js';
import { requireRoleCeiling } from '../lib/role-grants.js';
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import {
  BusinessRuleError, checkPermission, PERMISSIONS,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '@nexus/service-utils';
import { hashPassword, validatePasswordStrength } from '@nexus/security';
import { runInTenantScope } from '@nexus/service-utils';
import { withInviteToken } from '../lib/email-scope.js';
import { rawLookupClientForRoutes } from '../lib/raw-lookup-client.js';
import { TOPICS } from '@nexus/kafka';
import type { AuthPrisma } from '../prisma.js';
import type { JwksKeyStore } from '../lib/jwt.js';
import { loginWithPassword, type AuthResult } from './session-auth.js';

/** How long an invitation link stays usable unless the caller asks otherwise. */
export const DEFAULT_INVITE_TTL_DAYS = 7;
/** Upper bound on the TTL — an invite link is a bearer credential. */
export const MAX_INVITE_TTL_DAYS = 30;
/** Role granted when the inviter does not pick one: the least-privileged sales role. */
export const DEFAULT_INVITE_ROLE = 'SALES_REP';

export type InvitationStatus = 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';

interface Placement {
  departmentId?: string | null;
  levelId?: string | null;
  managerId?: string | null;
  jobTitle?: string | null;
}

async function checkPlacement(tx: Pick<AuthPrisma,'department'|'level'|'user'>, tenantId:string, placement: Placement) {
  const { departmentId, levelId, managerId } = placement;
  if (departmentId && !await tx.department.findFirst({where:{tenantId,id:departmentId},select:{id:true}}))
    throw new ValidationError('Select an existing department in this workspace.');
  if (levelId && !await tx.level.findFirst({where:{tenantId,id:levelId},select:{id:true}}))
    throw new ValidationError('Select an existing job level in this workspace.');
  if (managerId && !await tx.user.findFirst({where:{tenantId,id:managerId,isActive:true},select:{id:true}}))
    throw new ValidationError('Select an active manager in this workspace.');
}

export interface CreateInvitationInput extends Placement {
  email: string;
  firstName?: string;
  lastName?: string;
  /** Tenant role ids. Empty/omitted falls back to {@link DEFAULT_INVITE_ROLE}. */
  roleIds?: string[];
  expiresInDays?: number;
}

export interface InvitationSummary {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  roleIds: string[];
  status: InvitationStatus;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  lastSentAt: Date;
  sendCount: number;
  invitedBy: string | null;
}

export interface InvitationPreview {
  organisationName: string;
  organisationSlug: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  expiresAt: Date;
  status: InvitationStatus;
  /** True when the address already belongs to a member of this organisation. */
  alreadyMember: boolean;
}

export interface InvitationsServiceDeps {
  prisma: AuthPrisma;
  keyStore: JwksKeyStore;
  /** Base URL the invitee's accept link points at. */
  frontendUrl?: string;
  /** Injectable clock so expiry rules are testable without waiting. */
  now?: () => Date;
}

interface InvitationRow extends Placement {
  id: string;
  tenantId: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  roleIds: string[];
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  lastSentAt: Date;
  sendCount: number;
  invitedBy: string | null;
}

/** Normalise an invitee address. Invitations match on the normalised form. */
function normaliseEmail(email: string): string {
  const normalised = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalised)) {
    throw new ValidationError('A valid email address is required');
  }
  return normalised;
}

/** The raw token goes in the link; only its hash is stored. */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Derive the status of an invitation from its columns plus the clock. Status is
 * never stored, so an invitation cannot be "PENDING" in the database and expired
 * in reality.
 */
export function invitationStatus(row: InvitationRow, now: Date): InvitationStatus {
  if (row.acceptedAt) return 'ACCEPTED';
  if (row.revokedAt) return 'REVOKED';
  if (row.expiresAt.getTime() <= now.getTime()) return 'EXPIRED';
  return 'PENDING';
}

function toSummary(row: InvitationRow, now: Date): InvitationSummary {
  return {
    id: row.id,
    email: row.email,
    firstName: row.firstName,
    lastName: row.lastName,
    roleIds: row.roleIds,
    status: invitationStatus(row, now),
    expiresAt: row.expiresAt,
    acceptedAt: row.acceptedAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
    lastSentAt: row.lastSentAt,
    sendCount: row.sendCount,
    invitedBy: row.invitedBy,
  };
}

/**
 * Organisation invitations: the only path by which a second person joins an
 * existing tenant.
 *
 * Rules this service enforces (each one is a way an invite can go wrong):
 * - an address that already belongs to a member is rejected, not silently
 *   invited again;
 * - re-inviting a pending invitee rotates the token, so the previous link stops
 *   working and only one live link exists per person;
 * - roles are resolved against the tenant when the invitation is created, so a
 *   deleted or foreign role cannot grant access at acceptance time;
 * - a link is single-use, expires, and can be revoked;
 * - accepting creates the membership and signs the person in, in one step.
 */
export function createInvitationsService(deps: InvitationsServiceDeps) {
  const now = deps.now ?? (() => new Date());


  function acceptUrl(token: string): string {
    return `${publicOrigin(deps.frontendUrl)}/accept-invitation?token=${encodeURIComponent(token)}`;
  }

  /**
   * Resolve the roles an invitation will grant, or fail.
   *
   * An explicit list must be entirely made of this tenant's roles. With no list,
   * the invitation falls back to {@link DEFAULT_INVITE_ROLE}; if the tenant has
   * no such role (a tenant created before the built-in catalogue, or one that
   * renamed it) the lowest-privilege system role is used rather than inviting
   * someone with no permissions at all.
   */
  async function resolveRoleIds(tenantId: string, roleIds?: string[], held?: string[]): Promise<string[]> {
    const requested = [...new Set((roleIds ?? []).filter((id) => typeof id === 'string' && id.length > 0))];
    if (requested.length > 0) {
      const found = await deps.prisma.role.findMany({
        where: { id: { in: requested }, tenantId },
        select: { id: true, name:true, permissions:true },
      });
      if (found.length !== requested.length) {
        const known = new Set(found.map((role) => role.id));
        const unknown = requested.filter((id) => !known.has(id));
        throw new ValidationError('One or more roles do not belong to this organisation', {
          fieldErrors: { roleIds: unknown },
        });
      }
      if (held) requireRoleCeiling(held,found);
      return requested;
    }

    const fallback = await deps.prisma.role.findFirst({
      where: { tenantId, name: DEFAULT_INVITE_ROLE, isSystem:true },
      select: { id:true, name:true, permissions:true },
    });
    if (fallback && held) requireRoleCeiling(held,[fallback]);
    if (!fallback) {
      throw new ValidationError('This organisation has no roles to grant; create a role first');
    }
    return [fallback.id];
  }

  async function findMember(tenantId: string, email: string): Promise<{ id: string } | null> {
    return deps.prisma.user.findFirst({
      where: { tenantId, email },
      select: { id: true },
    });
  }

  return {
    /**
     * Invite someone into the organisation, or re-issue a pending invitation.
     *
     * The raw token is NOT returned. It goes into the notification email and
     * nowhere else, because the token is the whole of the authentication at
     * accept time: whoever holds it becomes the account, with the invited
     * address. Handing it back to the inviter would let them accept on the
     * invitee's behalf and end up signed in as a colleague.
     */
    async createInvitation(
      tenantId: string,
      actorUserId: string,
      input: CreateInvitationInput, held?: string[]
    ): Promise<{ invitation: InvitationSummary; resent: boolean }> {
      const email = normaliseEmail(input.email);
      const ttlDays = input.expiresInDays ?? DEFAULT_INVITE_TTL_DAYS;
      if (!Number.isFinite(ttlDays) || ttlDays <= 0 || ttlDays > MAX_INVITE_TTL_DAYS) {
        throw new ValidationError(`expiresInDays must be between 1 and ${MAX_INVITE_TTL_DAYS}`);
      }

      const member = await findMember(tenantId, email);
      if (member) {
        throw new ConflictError('User', 'email');
      }

      const roleIds = await resolveRoleIds(tenantId, input.roleIds, held);
      const token = newToken();
      const tokenHash = hashToken(token);
      const issuedAt = now();
      const expiresAt = new Date(issuedAt.getTime() + ttlDays * 24 * 60 * 60 * 1000);

      const tenant = await deps.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true },
      });
      if (!tenant) throw new NotFoundError('Tenant', tenantId);

      const { row, resent } = await deps.prisma.$transaction(async (tx) => {
        const open = await tx.invitation.findFirst({
          where: { tenantId, pendingEmail: email },
        });

        const placement = {
          departmentId: input.departmentId ?? open?.departmentId ?? null,
          levelId: input.levelId ?? open?.levelId ?? null,
          managerId: input.managerId ?? open?.managerId ?? null,
          jobTitle: input.jobTitle ?? open?.jobTitle ?? null,
        };
        if (Object.values(placement).some(Boolean)) {
          if (!checkPermission(held ?? [],PERMISSIONS.USERS.UPDATE))
            throw new BusinessRuleError('Updating the reporting structure requires user management access.');
          await checkPlacement(tx,tenantId,placement);
        }

        const invitation = open
          ? await tx.invitation.update({
              where: { id: open.id, tenantId, acceptedAt: null, revokedAt: null },
              data: {
                ...placement,
                tokenHash,
                roleIds,
                firstName: input.firstName ?? open.firstName,
                lastName: input.lastName ?? open.lastName,
                invitedBy: actorUserId,
                expiresAt,
                lastSentAt: issuedAt,
                sendCount: { increment: 1 },
              },
            })
          : await tx.invitation.create({
              data: {
                tenantId,
                email,
                ...placement,
                pendingEmail: email,
                firstName: input.firstName ?? null,
                lastName: input.lastName ?? null,
                roleIds,
                tokenHash,
                invitedBy: actorUserId,
                expiresAt,
                lastSentAt: issuedAt,
              },
            });

        await tx.auditLog.create({
          data: {
            tenantId,
            userId: actorUserId,
            action: open ? 'INVITATION_RESENT' : 'INVITATION_CREATED',
            resource: 'invitation',
            resourceId: invitation.id,
            newValue: { email, roleIds, ...placement, expiresAt: expiresAt.toISOString(), sendCount: invitation.sendCount },
          },
        });

        // Delivery goes through the transactional outbox so an invitation is
        // never created without its email: notification-service consumes
        // `notification.requested` and sends it. The link is deliberately the
        // only place the raw token appears.
        await tx.outboxMessage.create({
          data: {
            topic: TOPICS.NOTIFICATIONS,
            tenantId,
            aggregateId: invitation.id,
            eventType: 'notification.requested',
            payload: {
              channel: 'email',
              to: email,
              subject: `You have been invited to ${tenant.name}`,
              title: `Join ${tenant.name}`,
              body:
                `You have been invited to join ${tenant.name} on Nexus. ` +
                `Follow the link to set your password and sign in. This invitation expires in ${ttlDays} day(s).`,
              actionUrl: acceptUrl(token),
              notificationType: 'organization.invitation',
              entityType: 'invitation',
              entityId: invitation.id,
              metadata: { invitationId: invitation.id, tenantId },
            },
            headers: {
              eventType: 'notification.requested',
              tenantId,
              source: 'auth-service',
            },
            status: 'PENDING',
          },
        });

        return { row: invitation as InvitationRow, resent: Boolean(open) };
      });

      return {
        invitation: toSummary(row, issuedAt),
        resent,
      };
    },

    /**
     * Rotate an invitation's token and hand the new one back.
     *
     * TEST-ONLY. The token is delivered only by the email that proves the invitee
     * controls the address, so no ordinary API caller can read it. A deployment
     * that has to drive the invite flow end to end (the production smoke test)
     * exposes this behind a route that refuses unless
     * NEXUS_EXPOSE_INVITATION_TOKEN is set and NODE_ENV is not production.
     *
     * Rotating invalidates the emailed link on purpose: a token that can be read
     * out of a response is a token the inviter could use to accept as the
     * invitee, so the old one must stop working the moment this runs.
     */
    async rotateInvitationToken(
      tenantId: string,
      actorUserId: string,
      invitationId: string
    ): Promise<{ invitation: InvitationSummary; token: string }> {
      const at = now();
      const existing = (await deps.prisma.invitation.findFirst({
        where: { id: invitationId, tenantId },
      })) as unknown as InvitationRow | null;
      if (!existing) throw new NotFoundError('Invitation', invitationId);

      const status = invitationStatus(existing, at);
      if (status !== 'PENDING') {
        throw new BusinessRuleError(`This invitation is ${status.toLowerCase()} and cannot be re-issued.`);
      }

      const token = newToken();
      await deps.prisma.$transaction(async (tx) => {
        await tx.invitation.update({
          where: { id: existing.id },
          data: { tokenHash: hashToken(token), lastSentAt: at, sendCount: { increment: 1 } },
        });
        // Who rotated which invitation is the whole value of this entry: the
        // route exists to be looked at afterwards, and "a token was rotated"
        // without an actor is not evidence. userId is the actor, resourceId the
        // invitation, and the invited address is copied in so the row can be read
        // without joining the invitation table months later.
        await tx.auditLog.create({
          data: {
            tenantId,
            userId: actorUserId,
            action: 'INVITATION_TOKEN_ROTATED',
            resource: 'invitation',
            resourceId: existing.id,
            newValue: {
              reason: 'test-token-route',
              at: at.toISOString(),
              invitedEmail: existing.email,
              rotatedBy: actorUserId,
              invitationId: existing.id,
            },
          },
        });
      });

      return { invitation: toSummary(existing, at), token };
    },

    /** Invitations for this organisation, newest first, optionally filtered. */
    async listInvitations(
      tenantId: string,
      filters: { status?: InvitationStatus; email?: string; page?: number; limit?: number } = {}
    ) {
      const at = now();
      const page = filters.page ?? 1;
      const limit = filters.limit ?? 50;
      const byStatus = {
        ACCEPTED: { acceptedAt: { not: null } },
        REVOKED: { acceptedAt: null, revokedAt: { not: null } },
        PENDING: { acceptedAt: null, revokedAt: null, expiresAt: { gt: at } },
        EXPIRED: { acceptedAt: null, revokedAt: null, expiresAt: { lte: at } },
      };
      const where = {
        tenantId,
        ...(filters.email ? { email: normaliseEmail(filters.email) } : {}),
        ...(filters.status ? byStatus[filters.status] : {}),
      };
      return deps.prisma.$transaction(async tx => {
        const total = await tx.invitation.count({ where });
        const rows = await tx.invitation.findMany({
          where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit,
        });
        return { invitations: rows.map(row => toSummary(row as unknown as InvitationRow, at)), total, page, limit };
      }, { isolationLevel: 'RepeatableRead' });
    },

    /** Revoke a pending invitation. Accepted invitations cannot be revoked. */
    async revokeInvitation(tenantId: string, actorUserId: string, id: string): Promise<InvitationSummary> {
      const row = (await deps.prisma.invitation.findFirst({
        where: { id, tenantId },
      })) as unknown as InvitationRow | null;
      if (!row) throw new NotFoundError('Invitation', id);
      if (row.acceptedAt) {
        throw new BusinessRuleError('This invitation has already been accepted and cannot be revoked');
      }
      if (row.revokedAt) {
        return toSummary(row, now());
      }

      const at = now();
      const updated = (await deps.prisma.$transaction(async (tx) => {
        const invitation = await tx.invitation.update({
          where: { id: row.id, tenantId, acceptedAt: null, revokedAt: null },
          // Clearing pendingEmail frees the (tenant, email) slot so the address
          // can be invited again, while the row keeps its history.
          data: { revokedAt: at, pendingEmail: null },
        });
        await tx.auditLog.create({
          data: {
            tenantId,
            userId: actorUserId,
            action: 'INVITATION_REVOKED',
            resource: 'invitation',
            resourceId: row.id,
            newValue: { email: row.email, revokedAt: at.toISOString() },
          },
        });
        return invitation;
      })) as unknown as InvitationRow;

      return toSummary(updated, at);
    },

    /**
     * What an invitee sees before setting a password: which organisation invited
     * them, to which address, and whether the link still works. Unknown, revoked
     * and expired tokens are reported distinctly so the page can explain itself.
     */
    async previewInvitation(token: string): Promise<InvitationPreview> {
      if (!token || token.length < 16) {
        throw new ValidationError('This invitation link is not valid');
      }
      const at = now();
      // The token is the credential: the policy admits exactly the invitation
      // whose hash it names, and the tenant comes from that row.
      // Two bound steps, the same shape as the reset path: the invitation is
      // admitted by the token hash the caller presented, and the workspace behind it
      // by the tenant that row names. The tenant include used to ride inside the
      // token-bound transaction, where the Tenant policies admit nothing, so
      // row.tenant came back null and the preview threw.
      const invitation = (await withInviteToken(
        rawLookupClientForRoutes(deps.prisma),
        hashToken(token),
        (tx) => tx.invitation.findUnique({ where: { tokenHash: hashToken(token) } })
      )) as unknown as InvitationRow | null;

      if (!invitation) throw new NotFoundError('Invitation', 'token');

      const tenant = await runInTenantScope({ tenantId: invitation.tenantId }, () =>
        deps.prisma.tenant.findUnique({
          where: { id: invitation.tenantId },
          select: { name: true, slug: true },
        })
      );
      if (!tenant) throw new NotFoundError('Tenant', invitation.tenantId);

      const row = { ...invitation, tenant };

      if (!row) throw new NotFoundError('Invitation', 'token');
      const status = invitationStatus(row, at);
      if (status === 'REVOKED') {
        throw new BusinessRuleError('This invitation was withdrawn. Ask the person who invited you for a new one.');
      }
      const alreadyMember = Boolean(
        await runInTenantScope({ tenantId: row.tenantId }, () => findMember(row.tenantId, row.email))
      );

      return {
        organisationName: row.tenant.name,
        organisationSlug: row.tenant.slug,
        email: row.email,
        firstName: row.firstName,
        lastName: row.lastName,
        expiresAt: row.expiresAt,
        status,
        alreadyMember,
      };
    },

    /**
     * Accept an invitation: create the membership, consume the link, and sign the
     * person in. The invitation is marked accepted inside the same transaction
     * that creates the user, so a failed acceptance cannot burn the link.
     */
    async acceptInvitation(
      request: FastifyRequest,
      input: { token: string; firstName?: string; lastName?: string; password: string },
      meta: { userAgent?: string; ip?: string }
    ): Promise<AuthResult> {
      if (!input.token || input.token.length < 16) {
        throw new ValidationError('This invitation link is not valid');
      }
      const strength = validatePasswordStrength(input.password);
      if (!strength.valid) {
        throw new ValidationError(strength.errors?.[0] ?? 'Password does not meet the security policy', {
          fieldErrors: { password: strength.errors ?? [] },
        });
      }

      const at = now();
      const tokenHash = hashToken(input.token);

      // One transaction: the token is bound first (so the invitation is visible),
      // then the tenant the invitation names is bound for everything after it.
      // Both settings are transaction-local, so neither survives the commit.
      const raw = rawLookupClientForRoutes(deps.prisma);
      const created = await raw.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `SELECT set_config($1, $2, true)`,
          'app.invite_token',
          tokenHash
        );
        {
          const row = (await tx.invitation.findUnique({
            where: { tokenHash },
          })) as unknown as InvitationRow | null;

          if (!row) throw new NotFoundError('Invitation', 'token');

          await tx.$executeRawUnsafe(
            `SELECT set_config($1, $2, true)`,
            'app.current_tenant_id',
            row.tenantId
          );

          const tenant = await tx.tenant.findUnique({ where: { id: row.tenantId }, select: { slug: true } });
          if (!tenant) throw new NotFoundError('Tenant', row.tenantId);
          const status = invitationStatus(row, at);
          if (status === 'REVOKED') {
            throw new BusinessRuleError('This invitation was withdrawn. Ask the person who invited you for a new one.');
          }
          if (status === 'ACCEPTED') {
            throw new ConflictError('Invitation', 'already accepted');
          }
          if (status === 'EXPIRED') {
            throw new BusinessRuleError('This invitation has expired. Ask the person who invited you for a new one.');
          }

          const existing = await tx.user.findFirst({
            where: { tenantId: row.tenantId, email: row.email },
            select: { id: true },
          });
          if (existing) {
            throw new ConflictError('User', 'email');
          }

          // Re-resolve the roles now: a role deleted between invite and accept
          // must not silently produce a member with no permissions.
          const roles = await tx.role.findMany({
            where: { id: { in: row.roleIds }, tenantId: row.tenantId },
            select: { id: true },
          });
          if (!roles.length || roles.length !== row.roleIds.length) {
            throw new BusinessRuleError(
              'The roles on this invitation no longer exist in this organisation. Ask the person who invited you to re-send it.'
            );
          }

          const firstName = (input.firstName ?? row.firstName ?? '').trim();
          const lastName = (input.lastName ?? row.lastName ?? '').trim();
          if (!firstName || !lastName) {
            throw new ValidationError('First name and last name are required');
          }

          // The password is hashed here, not by the caller, so the plaintext never
          // leaves this function.
          const passwordHash = await hashPassword(input.password);

          const {departmentId,levelId,managerId,jobTitle} = row;
          await checkPlacement(tx,row.tenantId,row);
          const profile = (departmentId || levelId || managerId || jobTitle)
            ? {create:{tenantId:row.tenantId,departmentId,levelId,managerId,jobTitle}} : undefined;
          const user = await tx.user.create({
            data: {
              tenantId: row.tenantId,
              email: row.email,
              firstName,
              lastName,
              keycloakId: `local:${row.tenantId}:${row.email}`,
              passwordHash,
              emailVerified: true,
              isActive: true,
              mustChangePassword: false,
              profile,
              bookingToken: randomBytes(16).toString('hex'),
              userRoles: { create: roles.map((role) => ({ roleId: role.id })) },
            },
            select: { id: true, tenantId: true, email: true },
          });

          await tx.invitation.update({
            where: { id: row.id, tokenHash, acceptedAt: null, revokedAt: null, expiresAt: { gt: now() } },
            data: { acceptedAt: at, acceptedBy: user.id, pendingEmail: null },
          });

          await tx.auditLog.create({
            data: {
              tenantId: row.tenantId,
              userId: user.id,
              action: 'INVITATION_ACCEPTED',
              resource: 'invitation',
              resourceId: row.id,
              newValue: { email: row.email, userId: user.id, roles: roles.map((role) => role.id) },
            },
          });

          return { user, tenantSlug: tenant.slug };
        }
      });

      // Sign the new member in with the password they just chose. Reusing the
      // login path means MFA policy, last-login bookkeeping and token issuance
      // behave exactly as they do for every other sign-in.
      return loginWithPassword(
        deps.keyStore,
        deps.prisma,
        request,
        created.user.email,
        input.password,
        meta,
        created.tenantSlug
      );
    },
  };
}

export type InvitationsService = ReturnType<typeof createInvitationsService>;
