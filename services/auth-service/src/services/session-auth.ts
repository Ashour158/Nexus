import { refreshAccess } from '../lib/role-grants.js';
import { signupPlan } from './usage.service.js';
import type { FastifyRequest } from 'fastify';
import { provisionWorkspaceRecords } from '../lib/workspace-provisioning.js';
import type { JwtPayload } from '@nexus/shared-types';
import { NexusError, NotFoundError, RLS_SETTINGS, ROLE_PERMISSIONS, UnauthorizedError, ValidationError } from '@nexus/service-utils';
import type { AuthPrisma } from '../prisma.js';
import {
  withAuthEmail,
  withAuthUserId,
  withBoundSettings,
  withSessionToken,
  withWorkspaceSlug,
} from '../lib/email-scope.js';
import { runInTenantScope } from '@nexus/service-utils';
import { verifyKeycloakAccessToken } from '../lib/keycloak.js';
import { hashPassword, validatePasswordStrength, verifyPassword } from '@nexus/security';
import { hashToken, randomToken } from '../lib/crypto-utils.js';
import { createHash, randomUUID } from 'node:crypto';
import { resolveUserPermissions } from '../lib/permissions.js';
import type { JwksKeyStore } from '../lib/jwt.js';
import { isMfaEnabled } from './mfa.service.js';

/**
 * Refresh tokens are bearer credentials, so only their SHA-256 hash is stored.
 * A database dump, a backup, or a log that captured the row can no longer be
 * replayed into a live session.
 */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function refreshExpiry(): Date {
  const raw = process.env.REFRESH_TOKEN_EXPIRY ?? '7d';
  const days = raw.endsWith('d') ? Number.parseInt(raw.slice(0, -1), 10) : 7;
  const ms = (Number.isFinite(days) ? days : 7) * 86400_000;
  return new Date(Date.now() + ms);
}

function accessExpiresIn(): string {
  return process.env.JWT_EXPIRY ?? '15m';
}

export interface LoginResult {
  accessToken: string;
  refreshToken: string;
  expiresIn: string;
  mfaRequired: false;
  /** True when the account was invited and hasn't reset its temp password yet. */
  mustChangePassword?: boolean;
}

export interface MfaChallengeResult {
  mfaRequired: true;
  mfaToken: string;
}

export type AuthResult = LoginResult | MfaChallengeResult;

/**
 * The unscoped client, for the lookups that run before a tenant is known. Set
 * once at startup (src/index.ts). Every use below wraps it in withAuthEmail, so
 * the policy admits only the rows for the email being resolved.
 */
let pinClientRef: AuthPrisma | null = null;

export function useRawPrismaForAuthLookups(client: AuthPrisma): void {
  pinClientRef = client;
}

function rawLookupClient(fallback: AuthPrisma): AuthPrisma {
  return pinClientRef ?? fallback;
}

export async function loginWithKeycloak(
  keyStore: JwksKeyStore,
  prisma: AuthPrisma,
  request: FastifyRequest,
  keycloakAccessToken: string,
  meta: { userAgent?: string; ip?: string }
): Promise<AuthResult> {
  const claims = await verifyKeycloakAccessToken(keycloakAccessToken);
  const keycloakId = claims.sub;
  const email =
    (typeof claims.email === 'string' && claims.email) ||
    (typeof claims.preferred_username === 'string' && claims.preferred_username) ||
    `${keycloakId}@placeholder.local`;

  // The tenant comes from the token, or from an operator's explicit single-tenant
  // configuration. It is never guessed: falling back to "the first active tenant"
  // silently bound a user to whichever organisation happened to sort first, which
  // is a cross-tenant identity bug rather than a convenience.
  const claimedTenant = typeof claims.tenant_id === 'string' && claims.tenant_id ? claims.tenant_id : undefined;
  const configuredTenant = process.env.DEFAULT_TENANT_SLUG;
  const tenantSlug = claimedTenant ?? configuredTenant;

  if (!tenantSlug) {
    throw new UnauthorizedError('Keycloak token carries no tenant_id claim');
  }

  // The slug is the credential here, so it is the value the policy admits: Tenant
  // has no tenantId column, and its policies are the bound id and an exact slug
  // match. Reading it on the raw client with nothing bound returned null and
  // answered "Tenant not found" for every Keycloak login.
  const tenant = await withWorkspaceSlug(rawLookupClient(prisma), tenantSlug, (tx) =>
    (tx as unknown as AuthPrisma).tenant.findUnique({ where: { slug: tenantSlug } })
  );

  if (!tenant) {
    throw new NotFoundError('Tenant', tenantSlug);
  }
  if (!tenant.isActive) {
    throw new UnauthorizedError('This workspace is not active');
  }

  ((request as any).requestContext as { set: (key: string, value: string) => void }).set('tenantId', tenant.id);

  const firstName =
    (typeof claims.given_name === 'string' && claims.given_name) || email.split('@')[0] || 'User';
  const lastName = (typeof claims.family_name === 'string' && claims.family_name) || '';

  const user = await runInTenantScope({ tenantId: tenant.id }, () => prisma.user.upsert({
    where: { keycloakId },
    create: {
      tenantId: tenant.id,
      keycloakId,
      email,
      firstName,
      lastName,
      emailVerified: true,
    },
    update: {
      email,
      firstName,
      lastName,
      lastLoginAt: new Date(),
    },
  }));

  if (!user.isActive) throw new UnauthorizedError('Account suspended');
  // Check MFA
  return runInTenantScope({ tenantId: tenant.id }, () => finalizeSession(keyStore, prisma, user, meta));
}

/**
 * Email/password login against the local user store (passwordHash). This is the
 * interim credential flow the web login form uses; Keycloak SSO layers on top via
 * loginWithKeycloak. Returns the same session shape so both paths are interchangeable.
 */
export async function loginWithPassword(
  keyStore: JwksKeyStore,
  prisma: AuthPrisma,
  request: FastifyRequest,
  email: string,
  password: string,
  meta: { userAgent?: string; ip?: string },
  /**
   * Optional workspace (tenant) slug. The same email can exist in more than one
   * workspace (`@@unique([tenantId, email])`); when the caller knows which
   * workspace to sign into it passes the slug and we scope the lookup to it.
   * Without a slug we fall back to the first active match (single-workspace
   * users, and legacy callers, are unaffected).
   */
  tenantSlug?: string
): Promise<AuthResult> {
  const normalizedEmail = email.toLowerCase().trim();
  const where: { email: string; isActive: boolean; tenantId?: string } = {
    email: normalizedEmail,
    isActive: true,
  };
  if (tenantSlug?.trim()) {
    const tenant = await withWorkspaceSlug(rawLookupClient(prisma), tenantSlug, (tx) =>
      (tx as unknown as AuthPrisma).tenant.findUnique({
        where: { slug: tenantSlug.toLowerCase().trim() },
        select: { id: true },
      })
    );
    // Unknown workspace → uniform invalid-credentials error (no enumeration).
    if (!tenant) {
      await verifyPassword(password, '$2b$10$0000000000000000000000000000000000000000000000000000').catch(() => false);
      throw new UnauthorizedError('Invalid email or password');
    }
    where.tenantId = tenant.id;
  }
  // No tenant is known yet: the row is found through the email-keyed policy.
  const user = await withAuthEmail(rawLookupClient(prisma), normalizedEmail, (tx) =>
    tx.user.findFirst({ where })
  );
  // Uniform error + a verify against a dummy hash to reduce timing/user-enumeration signal.
  if (!user || !user.passwordHash) {
    await verifyPassword(password, '$2b$10$0000000000000000000000000000000000000000000000000000').catch(() => false);
    throw new UnauthorizedError('Invalid email or password');
  }
  const ok = await verifyPassword(password, user.passwordHash);
  if (!ok) {
    await runInTenantScope({tenantId:user.tenantId,userId:user.id}, async () =>
      await prisma.auditLog.create({data:{
        tenantId:user.tenantId,userId:user.id,action:'auth.login.failed',resource:'session',
        ipAddress:meta.ip,userAgent:meta.userAgent,
      }}));
    throw new UnauthorizedError('Invalid email or password');
  }

  ((request as any).requestContext as { set: (key: string, value: string) => void }).set('tenantId', user.tenantId);
  // From here the tenant is known, so every write runs inside it.
  return runInTenantScope({ tenantId: user.tenantId, userId: user.id }, async () => {
    const result = await finalizeSession(keyStore, prisma, user, meta);
    if (!result.mfaRequired) {
      await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
      await prisma.auditLog.create({data:{
        tenantId:user.tenantId,userId:user.id,action:'auth.login',resource:'session',
        ipAddress:meta.ip,userAgent:meta.userAgent,
      }});
    }
    return result;
  });
}

/** A workspace an email belongs to — the shape the login picker consumes. */
export interface WorkspaceRef {
  tenantId: string;
  slug: string;
  name: string;
}

/**
 * Lists the workspaces (tenants) an email has an active account in. Powers the
 * multi-workspace login picker: the web form calls this first; if more than one
 * workspace comes back it asks the user to choose before submitting the password.
 * Returns an empty list for unknown emails (the caller must not leak that
 * difference to the user).
 */
export async function listWorkspacesForEmail(
  prisma: AuthPrisma,
  email: string
): Promise<WorkspaceRef[]> {
  const normalizedEmail = email.toLowerCase().trim();
  if (!normalizedEmail) return [];
  // One SECURITY DEFINER function rather than a join, because the Tenant rows
  // behind these memberships are exactly what the Tenant policies refuse to hand to
  // a caller with no tenant bound: the relation read returned null and the picker
  // answered "no workspaces" for every address. The function takes the address the
  // caller typed and returns name and slug only.
  // The same pin the other pre-tenant lookups use: app.auth_email is bound inside
  // one transaction, and the User policy's email arm admits exactly the row this
  // address names. The SECURITY DEFINER function would read without it, but the
  // pin is what keeps the guard on rather than asking for an exemption, and it is
  // what makes this call legal on a client that refuses to run unbound.
  const rows = await withAuthEmail(rawLookupClient(prisma), normalizedEmail, (tx) =>
    (tx as unknown as AuthPrisma).$queryRaw<Array<{ tenantId: string; slug: string; name: string }>>`
      SELECT "tenantId", slug, name FROM auth_workspaces_for_email(${normalizedEmail})`
  );
  return rows.map((t) => ({ tenantId: t.tenantId, slug: t.slug, name: t.name }));
}

/** Derive a URL-safe workspace slug from a company name. */
function slugifyWorkspace(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'workspace';
}

export interface RegisterWorkspaceInput {
  organization?:{ kind:'company'|'business_line'; legalName?:string;industry?:string;country?:string;timezone:string };
  companyName: string;
  email: string;
  password: string;
  firstName: string;
  lastName: string;
}

/**
 * Self-service workspace signup: atomically provisions a new tenant, seeds the
 * built-in roles (from ROLE_PERMISSIONS), and creates the first user as its
 * SUPER_ADMIN — then issues a session so the caller is signed straight in.
 * The email only needs to be unique WITHIN the new tenant (`@@unique([tenantId,
 * email])`), so the same address can own or join multiple workspaces.
 */
export async function registerWorkspace(
  keyStore: JwksKeyStore,
  prisma: AuthPrisma,
  request: FastifyRequest,
  input: RegisterWorkspaceInput,
  meta: { userAgent?: string; ip?: string }
): Promise<AuthResult> {
  const email = input.email.toLowerCase().trim();
  const companyName = input.companyName.trim();
  const firstName = input.firstName.trim();
  const lastName = input.lastName.trim();
  if (!companyName || !firstName || !lastName || !email) {
    throw new ValidationError('Company name, your name, and email are all required');
  }
  const strength = validatePasswordStrength(input.password);
  if (!strength.valid) {
    throw new ValidationError(strength.errors?.[0] ?? 'Password does not meet the security policy');
  }

  // Resolve a unique workspace slug (append a short suffix on collision). The
  // clash check reads other tenants' rows by slug, which is what the slug arm of
  // the Tenant policy is for.
  const base = slugifyWorkspace(companyName);
  let slug = base;
  for (let i = 0; i < 5; i += 1) {
    const clash = await withWorkspaceSlug(rawLookupClient(prisma), slug, (tx) =>
      (tx as unknown as AuthPrisma).tenant.findUnique({ where: { slug }, select: { id: true } })
    );
    if (!clash) break;
    slug = `${base}-${randomToken(3).toLowerCase()}`;
  }

  const passwordHash = await hashPassword(input.password);

  // Bootstrap the tenant + its roles + admin with the tenant bound to the id this
  // code is about to write.
  //
  // This used to be runCrossTenant, which switched the application layer off and
  // told the database nothing: the tenant-scoped policies still had no tenant, so
  // the create would fail closed the day this table is forced. Binding the id is
  // not a marker that says "trust me" - it is a value this code is about to write,
  // and it is exactly what the policy compares.
  const entitlement = signupPlan();
  const newTenantId = randomUUID();
  const user = await withBoundSettings(
    rawLookupClient(prisma),
    { [RLS_SETTINGS.tenant]: newTenantId },
    async (tx) => {
      const client = tx as unknown as AuthPrisma;
      const tenant = await client.tenant.create({
        data: { id: newTenantId, slug, name: companyName,
          settings: {
            signupPending: true,
            ...(input.organization && {
              workspaceKind:input.organization.kind,
              workspace:{businessTimezone:input.organization.timezone},
            }),
          },
        },
      });
      if (input.organization) {
        const { legalName,industry,country,timezone } = input.organization;
        await client.company.create({data:{
          tenantId:tenant.id,name:companyName,legalName:legalName ?? companyName,industry,country,timezone,
        }});
      }
      if (entitlement) {
        await client.tenantEntitlement.create({ data: { tenantId: tenant.id, ...entitlement } });
      }
      // Seed the full built-in role catalogue so the roles admin isn't empty.
      await client.role.createMany({
        data: Object.entries(ROLE_PERMISSIONS).map(([name, permissions]) => ({
          tenantId: tenant.id,
          name,
          description: `${name} (built-in)`,
          permissions,
          isSystem: true,
        })),
      });
      const superAdmin = await client.role.findFirst({
        where: { tenantId: tenant.id, name: 'SUPER_ADMIN' },
        select: { id: true },
      });
      if (!superAdmin) throw new Error('Workspace administrator role was not created');
      return client.user.create({
        data: {
          tenantId: tenant.id,
          email,
          firstName,
          lastName,
          keycloakId: `local:${tenant.id}:${email}`,
          ...(input.organization && {timezone:input.organization.timezone}),
          passwordHash,
          emailVerified: true,
          isActive: true,
          bookingToken: hashToken(randomToken(16)),
          ...(superAdmin ? { userRoles: { create: { roleId: superAdmin.id } } } : {}),
        },
      });
    }
  );

  (request as unknown as { requestContext: { set: (k: string, v: string) => void } }).requestContext.set(
    'tenantId',
    user.tenantId
  );

  // finalizeSession reads MFA configuration, roles and the session row, all of
  // which the person-keyed policies admit only with the scope entered. Setting
  // requestContext above does not enter it: the preHandler that does that has
  // already run.
  return runInTenantScope({ tenantId: user.tenantId, userId: user.id }, () =>
    finalizeSession(keyStore, prisma, user, meta, true)
  );
}

/**
 * Shared session issuance: MFA gate → resolve assigned roles → persist
 * refresh session → mint access token. Used by both Keycloak and password login.
 */
/** A session as handed to the caller: the raw token exists only in this value. */
export interface IssuedSession {
  sessionId: string;
  refreshToken: string;
  familyId: string;
}

/**
 * Create a session row holding only the token's hash.
 *
 * `familyId` links every session produced by one sign-in through its rotations;
 * passing the predecessor's family on rotation is what makes reuse detection
 * able to revoke the whole chain.
 */
export async function createSession(
  prisma: AuthPrisma,
  user: { id: string },
  meta: { userAgent?: string; ip?: string },
  opts: { mfaVerified?: boolean; familyId?: string } = {}
): Promise<IssuedSession> {
  const refreshToken = randomToken(48);
  const familyId = opts.familyId ?? randomToken(16);
  const session = await prisma.session.create({
    data: {
      userId: user.id,
      refreshTokenHash: hashRefreshToken(refreshToken),
      familyId,
      expiresAt: refreshExpiry(),
      userAgent: meta.userAgent,
      ipAddress: meta.ip,
      mfaVerified: opts.mfaVerified ?? false,
    },
    select: { id: true },
  });
  return { sessionId: session.id, refreshToken, familyId };
}

/** Revoke every session in a rotation family. */
export async function revokeSessionFamily(prisma: AuthPrisma, familyId: string): Promise<void> {
  await prisma.session.deleteMany({
    where: { OR: [{ familyId }, { id: familyId }] },
  });
}

/**
 * Issue a full session for an already-authenticated user. Exported so a flow that
 * invalidates the caller's sessions (a password change) can hand back a fresh one
 * instead of logging the person out mid-action.
 */
export async function issueSession(
  keyStore: JwksKeyStore,
  prisma: AuthPrisma,
  user: { id: string; tenantId: string; email: string; mustChangePassword?: boolean },
  meta: { userAgent?: string; ip?: string }
): Promise<AuthResult> {
  return finalizeSession(keyStore, prisma, user, meta);
}

function setupPending() {
  return new NexusError('WORKSPACE_PENDING',
    'Your workspace was saved. Setup is still pending. Sign in again in a minute to resume setup.', 503);
}

async function finalizeSession(
  keyStore: JwksKeyStore,
  prisma: AuthPrisma,
  user: { id: string; tenantId: string; email: string; mustChangePassword?: boolean },
  meta: { userAgent?: string; ip?: string },
  registering = false
): Promise<AuthResult> {
  const withRoles = await prisma.user.findUnique({
    where: { id: user.id },
    include: {
      tenant: { select: { settings: true, isActive: true } },
      userRoles: { include: { role: true } },
    },
  });
  if (withRoles?.isActive === false || withRoles?.tenant?.isActive === false) throw new UnauthorizedError('Account suspended');
  if (!withRoles) throw new NotFoundError('User', user.id);

  // A pending signup survives a process restart. Claim a short lease atomically
  // so simultaneous owner sign-ins cannot both seed the workspace. No database
  // connection is held during the CRM request. A stale writer cannot clear a
  // newer lease or overwrite another change to the workspace settings.
  const settings = withRoles.tenant?.settings;
  if (settings && typeof settings === 'object' && !Array.isArray(settings) && settings.signupPending === true) {
    if (!withRoles.userRoles.some(grant => grant.role.name === 'SUPER_ADMIN') ||
        Number(settings.signupLeaseUntil) > Date.now()) throw setupPending();
    const lease = { ...settings, signupLeaseUntil: Date.now() + 30000, signupLease: randomUUID() };
    try {
      const claim = await prisma.tenant.updateMany({
        where: { id: user.tenantId, isActive: true, settings: { equals: settings } },
        data: { settings: lease },
      });
      if (claim.count !== 1) throw setupPending();
      const result = await provisionWorkspaceRecords({ tenantId: user.tenantId, ownerId: user.id });
      const next = { ...settings };
      delete next.signupLease;
      delete next.signupLeaseUntil;
      if (result.ok) delete next.signupPending;
      const saved = await prisma.tenant.updateMany({
        where: { id: user.tenantId, isActive: true, settings: { equals: lease } },
        data: { settings: next },
      });
      if (!result.ok || saved.count !== 1) throw setupPending();
    } catch {
      throw setupPending();
    }
  } else if (registering) {
    throw setupPending();
  }

  const mfaRequired = await isMfaEnabled(prisma, user.id);
  if (mfaRequired) {
    const mfaToken = await keyStore.sign(
      { sub: user.id, type: 'mfa_challenge', tenantId: user.tenantId },
      { expiresIn: '5m' }
    );
    return { mfaRequired: true, mfaToken };
  }

  // Never infer a role on sign-in. Provisioning or an administrator grants it.
  const roles = withRoles.userRoles.map(ur => ur.role);
  const { roleNames, permissions } = resolveUserPermissions(roles);

  const issued = await createSession(prisma, user, meta, { mfaVerified: false });

  const payload: JwtPayload = {
    sub: user.id,
    tenantId: user.tenantId,
    email: user.email,
    roles: user.mustChangePassword ? [] : roleNames,
    permissions: user.mustChangePassword ? [] : permissions,
    ...(user.mustChangePassword ? { passwordChangeOnly: true } : {}),
  };

  const accessToken = await keyStore.sign({ ...payload, name:[withRoles.firstName,withRoles.lastName].filter(Boolean).join(' '), accessVersion: withRoles.accessVersion ?? 0 } as Record<string, unknown>, {
    expiresIn: accessExpiresIn(),
  });

  return {
    accessToken,
    refreshToken: issued.refreshToken,
    expiresIn: accessExpiresIn(),
    mfaRequired: false,
    ...(user.mustChangePassword ? { mustChangePassword: true } : {}),
  };
}

/**
 * Exchange a refresh token for a new access token, rotating the refresh token.
 *
 * Four things are checked before a rotation is allowed, because each one is a way
 * a stolen or stale token becomes a live session:
 *   1. the token hash must match a session (it is never compared to a raw value);
 *   2. a session that was already rotated (`replacedBy` set) means the token has
 *      been replayed — the whole rotation family is revoked;
 *   3. the session must not be expired;
 *   4. the user and the workspace must still be active, so deactivating someone
 *      takes effect at the next refresh instead of whenever the token lapses.
 */
export async function refreshTokens(
  keyStore: JwksKeyStore,
  prisma: AuthPrisma,
  refreshToken: string
): Promise<{ accessToken: string; refreshToken: string; expiresIn: string }> {
  // Three steps, because this path has no JWT and each read needs a different
  // setting: the session row is admitted by the hash the caller presented, the user
  // by the id that row names, and everything after by the tenant that user belongs
  // to. Reading them in one query returned nothing under the policies, and the
  // caller saw "invalid refresh token" for a valid one.
  const raw = rawLookupClient(prisma);
  const presentedHash = hashRefreshToken(refreshToken);

  const session = await withSessionToken(raw, presentedHash, (tx) =>
    (tx as unknown as AuthPrisma).session.findFirst({
      where: { refreshTokenHash: presentedHash },
      select: {
        id: true,
        userId: true,
        familyId: true,
        replacedBy: true,
        expiresAt: true,
        mfaVerified: true,
      },
    })
  );
  if (!session) {
    throw new UnauthorizedError('Invalid refresh token');
  }

  const account = await withAuthUserId(raw, session.userId, (tx) =>
    (tx as unknown as AuthPrisma).user.findFirst({
      where: { id: session.userId },
      // The tenant relation is read below, inside the tenant scope: a relation
      // include here asks for the Tenant row while only the person is bound, and
      // the policy refuses it - which Prisma reports as "tenant is required to
      // return data, got null".
      select: {
        id: true,
        tenantId: true,
        email: true,
        isActive: true,
      },
    })
  );
  if (!account) {
    throw new UnauthorizedError('Invalid refresh token');
  }

  return runInTenantScope({ tenantId: account.tenantId, userId: account.id }, async () => {
    // Replay of an already-rotated token: treat the family as compromised.
    if (session.replacedBy) {
      await revokeSessionFamily(prisma, session.familyId ?? session.id);
      throw new UnauthorizedError('Invalid refresh token');
    }

    if (session.expiresAt.getTime() <= Date.now()) {
      await prisma.session.deleteMany({ where: { id: session.id } });
      throw new UnauthorizedError('Invalid refresh token');
    }

    const tenant = await prisma.tenant.findUnique({
      where: { id: account.tenantId },
      select: { isActive: true },
    });
    // The pre-tenant lookup can see this user, but never the tenant's roles.
    // Resolve current grants under the tenant policy before issuing a successor.
    const member = await prisma.user.findUnique({
      where: { id: account.id, tenantId: account.tenantId },
      select: {
        isActive: true, email: true, firstName:true, lastName:true, accessVersion: true, mustChangePassword: true,
        userRoles: { select: { role: { select: { name: true, permissions: true } } } },
      },
    });
    const accountUsable = account.isActive && member?.isActive && !member.mustChangePassword && tenant?.isActive;
    if (!accountUsable) {
      // Deactivated user or suspended workspace: drop this session and every
      // sibling, so the account cannot keep refreshing on another device.
      await revokeSessionFamily(prisma, session.familyId ?? session.id);
      throw new UnauthorizedError('Invalid refresh token');
    }

    const { roleNames, permissions } = resolveUserPermissions(
      member.userRoles.map((ur: { role: { name: string; permissions: unknown } }) => ur.role)
    );

    // Rotate: the successor inherits the family, and this row is marked as used.
    const issued = await createSession(
      prisma,
      account,
      {},
      { mfaVerified: session.mfaVerified, familyId: session.familyId ?? session.id }
    );
    await prisma.session.update({
      where: { id: session.id },
      data: { replacedBy: issued.sessionId, expiresAt: new Date() },
    });

    const payload: JwtPayload = {
      sub: account.id,
      tenantId: account.tenantId,
      email: member.email,
      roles: roleNames,
      permissions,
    };

    const accessToken = await keyStore.sign({ ...payload, name:[member.firstName,member.lastName].filter(Boolean).join(' '), accessVersion: member.accessVersion ?? 0 } as Record<string, unknown>, {
      expiresIn: accessExpiresIn(),
    });

    return { accessToken, refreshToken: issued.refreshToken, expiresIn: accessExpiresIn() };
  });
}

export async function revokeSession(
  prisma: AuthPrisma,
  refreshToken: string | undefined,
  userId: string
): Promise<void> {
  if (refreshToken) {
    const s = await prisma.session.findFirst({
      where: { refreshTokenHash: hashRefreshToken(refreshToken), userId },
    });
    if (s) {
      await prisma.session.delete({ where: { id: s.id } });
    }
    return;
  }
  await prisma.session.deleteMany({ where: { userId } });
}

// End a cookie-backed session even if its access token has expired. Binding
// the session hash and then the user gives us the two RLS scopes needed here.
export async function endBrowserSession(prisma: AuthPrisma, token:string) {
  const raw=rawLookupClient(prisma);
  const hash=hashRefreshToken(token);
  const session=await withSessionToken(raw,hash,tx=>(tx as unknown as AuthPrisma).session.findFirst({
    where:{refreshTokenHash:hash},select:{userId:true,id:true,familyId:true},
  }));
  if (!session) return;
  const account=await withAuthUserId(raw,session.userId,tx=>(tx as unknown as AuthPrisma).user.findFirst({
    where:{id:session.userId},select:{tenantId:true,id:true},
  }));
  if (!account) return;
  const {tenantId,id}=account;
  const family=session.familyId ?? session.id;
  await runInTenantScope({tenantId,userId:id},async()=>{
    const member=await prisma.$transaction(async tx=>{
      const removed=await tx.session.deleteMany({
        where:{userId:id,user:{tenantId},OR:[{familyId:family},{id:family}]},
      });
      if (!removed.count) return null;
      const next=await tx.user.update({
        where:{tenantId,id},data:{accessVersion:{increment:1}},
        select:{id:true,isActive:true,accessVersion:true},
      });
      await tx.auditLog.create({data:{tenantId,userId:id,action:'auth.logout',resource:'session'}});
      return next;
    });
    if (member) await refreshAccess(tenantId,[member]);
  });
}
