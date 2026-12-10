/**
 * Email-keyed lookups, the one place auth reads before a tenant is known.
 *
 * Login, password reset and the workspace picker all start from an email
 * address, and the tenant is derived FROM the row they find. Under the
 * tenant_isolation policy that read matches nothing (no tenant is bound), so
 * without this the product cannot be logged into at all.
 *
 * WHAT THIS DOES: opens one transaction, binds the normalised email to the
 * transaction-local `app.auth_email` setting, and runs the caller's query inside
 * it. The policy in 20261211150000_auth_email_lookup_policy admits exactly the
 * User rows whose email equals that setting.
 *
 * FAIL CLOSED: an empty email binds an empty string, which the policy's NULLIF
 * turns into NULL, so it admits nothing. Callers that need a tenant afterwards
 * must bind it themselves with runInTenantScope once the row is found: this
 * helper deliberately does not, because the tenant is the thing being looked up.
 */

export const AUTH_EMAIL_SETTING = 'app.auth_email';
/** Set from a password-reset row: admits exactly that one user. */
export const AUTH_USER_ID_SETTING = 'app.auth_user_id';
/** Set from an invitation link: admits exactly the invitation with that hash. */
export const INVITE_TOKEN_SETTING = 'app.invite_token';

/**
 * What the helpers need from a client: the ability to open a transaction and run
 * one raw statement in it. Deliberately NOT the extended client type.
 *
 * The extended type was the original signature and it was wrong: production
 * passes the extended client and the tests pass a plain PrismaClient, and both
 * are legitimate callers because all this needs is a transaction and a
 * statement. Requiring the extended type made the test's client fail
 * assignability, which surfaced as "the query returns {}" at every read of a
 * row field. Fixing the signature is the honest fix; casting the client would
 * have hidden it.
 */
export interface LookupSettingStatement {
  $executeRawUnsafe: (sql: string, ...values: unknown[]) => Promise<unknown>;
}

export interface LookupSettingClient<Tx> {
  $transaction: (fn: (tx: Tx) => Promise<unknown>) => Promise<unknown>;
}

/**
 * Bind one lookup setting inside a single transaction and run `fn` in it. The
 * setting is transaction-local, so it cannot outlive the transaction or leak
 * through a pooled connection, and a caller that asserts after the commit is
 * asserting on a different session.
 */
export async function withLookupSetting<Tx, T>(
  rawPrisma: LookupSettingClient<Tx>,
  setting: string,
  value: string,
  fn: (tx: Tx & LookupSettingStatement) => Promise<T>
): Promise<T> {
  return (await rawPrisma.$transaction(async (tx) => {
    const statement = tx as unknown as LookupSettingStatement;
    await statement.$executeRawUnsafe(`SELECT set_config($1, $2, true)`, setting, value);
    return fn(tx as Tx & LookupSettingStatement);
  })) as T;
}

export async function withAuthEmail<Tx, T>(
  rawPrisma: LookupSettingClient<Tx>,
  email: string,
  fn: (tx: Tx & LookupSettingStatement) => Promise<T>
): Promise<T> {
  return withLookupSetting(rawPrisma, AUTH_EMAIL_SETTING, email.toLowerCase().trim(), fn);
}

/**
 * The password-reset path. PasswordReset carries no tenantId (it is one of the
 * four auth tables still waiting on that decision), so the reset row itself is
 * readable; the user it points at is not, because User is tenant-scoped. This
 * admits exactly that one user id, and nothing else.
 */
export async function withAuthUserId<Tx, T>(
  rawPrisma: LookupSettingClient<Tx>,
  userId: string,
  fn: (tx: Tx & LookupSettingStatement) => Promise<T>
): Promise<T> {
  return withLookupSetting(rawPrisma, AUTH_USER_ID_SETTING, userId, fn);
}

/** The invitation link. The value is the token hash the column stores. */
export async function withInviteToken<Tx, T>(
  rawPrisma: LookupSettingClient<Tx>,
  tokenHash: string,
  fn: (tx: Tx & LookupSettingStatement) => Promise<T>
): Promise<T> {
  return withLookupSetting(rawPrisma, INVITE_TOKEN_SETTING, tokenHash, fn);
}
