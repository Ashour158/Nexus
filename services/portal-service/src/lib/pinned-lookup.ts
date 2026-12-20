/**
 * Credential lookups for the unauthenticated /portal/* surfaces.
 *
 * A public route has no JWT, so there is no tenant in the request and no
 * `app.current_tenant_id` for the policies to match: a plain `findUnique` returns
 * zero rows, and the customer gets a 404 on a link we emailed them. Each lookup
 * here runs in ONE transaction that first binds a transaction-local setting to the
 * credential, and the matching pin policy (see
 * prisma/migrations/20261210140000_public_surface_policies) admits exactly the row
 * that credential names.
 *
 * WHY set_config(..., true) AND NOT A SESSION SET
 * `true` makes the setting transaction-local. A session-level SET would be
 * inherited by whichever request next picks up that pooled connection, which is
 * the bug the pin exists to prevent.
 *
 * WHY THE PARAMETERS ARE BOUND, NOT INTERPOLATED
 * The credential comes straight off the wire. `$1`/`$2` are bound by the driver,
 * so a quote or a backslash in a token cannot escape into the SQL. (The platform's
 * buildTenantSessionSql does the same escaping by hand for the tenant setting; a
 * bound parameter is strictly better where it is available.)
 *
 * WHAT THE CALLER MUST NOT DO
 * The pins are read-only (`WITH CHECK (false)`), and the rule behind that is
 * deliberate: nothing but the lookup runs in this transaction. Everything after
 * it -- the view counter, the audit row, the branding read, the invite status
 * change -- runs under the tenant the lookup returned, through
 * runInTenantScope() and the tenant-scoped client. If you find yourself wanting to
 * write inside one of these transactions, the answer is the tenant scope, not a
 * wider pin.
 */

/** Setting names. They are part of the contract with the migration. */
/*
 * RULE: a pin runs on the RAW client, because a pin transaction has no tenant to
 * bind and the tenant-scoped client refuses to open a transaction without one -
 * the policy, not the client, is what limits the read to the row the pin names.
 */
export const PORTAL_TOKEN_SETTING = 'app.portal_token';
export const PORTAL_INVITE_SETTING = 'app.portal_invite_token';
export const PORTAL_LOGIN_EMAIL_SETTING = 'app.portal_login_email';

/**
 * The slice of a Prisma client these lookups need. Structural on purpose: the
 * generated client is a class with no index signature, and the tenant-scoped
 * client passes `$transaction` straight through to the underlying client.
 */
export interface TransactionalClient {
  $transaction: <T>(fn: (tx: TransactionalTransaction) => Promise<T>) => Promise<T>;
}

/** The subset of the transaction handle used here. */
export interface TransactionalTransaction {
  $queryRawUnsafe: (query: string, ...values: unknown[]) => Promise<unknown>;
  [delegate: string]: any;
}

async function withPinnedSetting<T>(
  client: TransactionalClient,
  setting: string,
  value: string,
  run: (tx: TransactionalTransaction) => Promise<T>
): Promise<T> {
  return client.$transaction(async (tx) => {
    await tx.$queryRawUnsafe('SELECT set_config($1, $2, true)', setting, value);
    return run(tx);
  });
}

export interface PinnedPortalToken {
  id: string;
  tenantId: string;
  token: string;
  entityType: 'QUOTE' | 'CONTRACT' | 'INVOICE' | 'ACCOUNT';
  entityId: string;
  expiresAt: Date;
  quoteVersion: number | null;
  quoteStatus: string | null;
}

/** The share-link row a token names, or null when no row carries that token. */
export function findPortalTokenByToken(
  client: TransactionalClient,
  token: string
): Promise<PinnedPortalToken | null> {
  return withPinnedSetting(client, PORTAL_TOKEN_SETTING, token, (tx) =>
    tx.portalToken.findUnique({ where: { token } })
  );
}

export interface PinnedInvitee {
  id: string;
  tenantId: string;
  email: string;
  status: string;
  inviteToken: string | null;
  inviteExpiresAt: Date | null;
}

/** The invited portal user a single-use invite token names, or null. */
export function findPortalInviteeByInviteToken(
  client: TransactionalClient,
  inviteToken: string
): Promise<PinnedInvitee | null> {
  return withPinnedSetting(client, PORTAL_INVITE_SETTING, inviteToken, (tx) =>
    tx.portalUser.findFirst({ where: { inviteToken } })
  );
}

export interface PinnedLoginCandidate {
  id: string;
  tenantId: string;
  accountId: string;
  email: string;
  name: string | null;
  passwordHash: string | null;
  acceptedAt: Date | null;
  status: string;
  isActive: boolean;
}

/**
 * Every ACTIVE portal user with this normalised email, across tenants.
 *
 * Deliberately `findMany`, not `findFirst`: the caller must refuse an ambiguous
 * address rather than log someone into whichever tenant the planner happened to
 * return first. See the route and the migration comment.
 */
export function findPortalLoginCandidates(
  client: TransactionalClient,
  normalisedEmail: string
): Promise<PinnedLoginCandidate[]> {
  return withPinnedSetting(client, PORTAL_LOGIN_EMAIL_SETTING, normalisedEmail, (tx) =>
    tx.portalUser.findMany({
      where: { email: normalisedEmail, isActive: true, status: 'ACTIVE' },
      select: {
        id: true,
        tenantId: true,
        accountId: true,
        email: true,
        name: true,
        passwordHash: true, acceptedAt: true,
        status: true,
        isActive: true,
      },
    })
  );
}
