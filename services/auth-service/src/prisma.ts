import { PrismaClient } from '../../../node_modules/.prisma/auth-client/index.js';
import { createPrismaClientWithReplicas } from '@nexus/service-utils/prisma-client';
import { createTenantScopedClient } from '@nexus/service-utils';
import { withFieldEncryption } from '@nexus/security';
import { attachSlowQueryLog } from '@nexus/service-utils/db';

/**
 * Tenant isolation — Section 35.1 semantics via Prisma 5 `$extends`.
 * Models without `tenantId` and global `Tenant` are excluded.
 */
// Models the tenant extension must NOT auto-scope. Two reasons appear here:
//  - genuinely tenant-less globals (Tenant), and
//  - identity control-plane models that auth-service queries *before* a tenant is
//    known. `User` is the critical one: login and password-reset look a user up by
//    email across all tenants (you derive the tenant *from* the user), so under
//    fail-closed enforcement (NEXUS_TENANT_ENFORCEMENT=on) an auto-injected tenant
//    filter would throw TenantContextError and make login impossible. Exempting
//    User here is safe because every *authenticated* User query in auth-service
//    (org/profile/permissions routes) already passes an explicit
//    `tenantId: jwt.tenantId` in its where clause — the extension was only ever
//    defense-in-depth for those, never the sole isolation boundary.
// `Invitation` joins them for the same reason as `PasswordReset`: the public
// accept/preview routes resolve an invitation from a token alone, before any
// tenant is known, so an auto-injected tenant filter would make the link
// unusable. Every authenticated invitation query in the admin surface passes an
// explicit `tenantId`, which is the real isolation boundary there.
// Models read before a tenant is known - Tenant, Session, UserRole, MfaConfiguration,
// PasswordReset, User, Invitation - are not exemptions any more: the tenant-scoped
// client has no skip list. Each is read through a pin in src/lib/email-scope.ts,
// which binds the credential the caller presented (email, user id, invite/reset/
// session token, workspace slug) and lets a policy admit exactly the row it names.

/**
 * The client for the pre-tenant lookups, and only for those.
 *
 * THE NAME THAT LIED: src/index.ts has always registered a "raw lookup client"
 * for the reads that happen before a tenant exists (withAuthEmail and its
 * siblings in src/lib/email-scope.ts). It was handed the client below - the one
 * built with `onMissingTenant: 'throw'` - so every one of those reads threw
 * "ran with no tenant in scope" instead of running. The wrapper intercepts raw
 * entry points too (packages/service-utils/src/tenant-scope.ts, RAW_OPERATIONS),
 * so `$queryRaw` was no escape, and a `$transaction` on it threw as well.
 *
 * The public workspace picker was the first caller to reach it on a real stack:
 * GET /bff/auth/auth/workspaces answered 500 INTERNAL_ERROR on the eighth deploy
 * drill, which is a login that cannot start.
 *
 * So there are two clients and the difference is the guard, not the connection
 * settings: this one has no tenant guard, because the caller has no tenant yet
 * and the pin it wraps (app.auth_email) is what admits the row. It is for those
 * pins. Anything with a tenant in hand uses createAuthPrisma().
 */
export function createAuthPrismaRaw() {
  return buildAuthPrisma();
}

export function createAuthPrisma(): AuthPrisma {
  return createTenantScopedClient(buildAuthPrisma() as any, { onMissingTenant: 'throw' }) as unknown as AuthPrisma;
}

function buildAuthPrisma() {
  const base = createPrismaClientWithReplicas(
    (url: string) => {
      const client = new PrismaClient({
        datasources: { db: { url } },
        log: [{ emit: 'event', level: 'query' }],
      });
      attachSlowQueryLog(client as any, 'auth-service');
      return client;
    },
    { connectionLimit: 5, poolTimeout: 10 }
  );

  // Wire field-level encryption for PII fields (GDPR Art. 32 compliance)
  const encryptionKey = process.env.ENCRYPTION_MASTER_KEY;
  if (encryptionKey && encryptionKey.length >= 32) {
    withFieldEncryption(base as any, encryptionKey, [
      // NOTE: `email` is intentionally NOT encrypted. Local login looks users up by
      // plaintext email (`findFirst({ where: { email } })`) and there is no
      // `emailHash` blind index on User — so an encrypted email is unfindable and
      // the account can never log in locally (it only surfaced once invited users
      // got a local password instead of Keycloak SSO). Proper fix = add an
      // `emailHash` blind index and look up by it; until then email stays plaintext
      // to match every existing loginnable user.
      { model: 'User', fields: ['phone', 'firstName', 'lastName'] },
      { model: 'UserProfile', fields: ['personalEmail', 'emergencyPhone', 'address', 'dateOfBirth'] },
      { model: 'SsoConfiguration', fields: ['certificate'] },
      { model: 'MfaConfiguration', fields: ['secret'] },
    ]);
  }

  // The connection and its extensions. The tenant guard is applied by
  // createAuthPrisma(), not here, so the pre-tenant lookups can hold a client
  // without one.
  return base;
}

export type AuthPrisma = ReturnType<typeof createAuthPrismaRaw>;
