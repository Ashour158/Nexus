/**
 * Credential lookups for the two public comm routes.
 *
 * Neither route carries a JWT, so there is no tenant in the request and no
 * `app.current_tenant_id` for the policies to match: a plain lookup returns zero
 * rows, and the caller gets a 200 while nothing happens. Each lookup here runs in
 * ONE transaction that first binds a transaction-local setting to the identifier the
 * credential names; the matching pin policy
 * (prisma/migrations/20261210140000_public_surface_policies) admits exactly that row,
 * which is how the tenant is discovered.
 *
 * The pins are read-only (`WITH CHECK (false)`): nothing but the lookup runs in these
 * transactions, and every write afterwards goes through the tenant scope, where
 * tenant_isolation governs it. Do not widen a pin to cover a write.
 *
 * `set_config(..., true)` is transaction-local on purpose. A session-level SET would
 * be inherited by the next request that picks up the pooled connection.
 */
/*
 * RULE: a pin runs on the RAW client, because a pin transaction has no tenant to
 * bind and the tenant-scoped client refuses to open a transaction without one -
 * the policy, not the client, is what limits the read to the row the pin names.
 */
export const COMM_TRACKING_SETTING = 'app.comm_tracking_message_id';
export const COMM_WAMID_SETTING = 'app.comm_wamid';

/** The slice of a Prisma client these lookups need (structural: the generated client has no index signature). */
export interface TransactionalClient {
  $transaction: <T>(fn: (tx: TransactionalTransaction) => Promise<T>) => Promise<T>;
}

export interface TransactionalTransaction {
  $queryRawUnsafe: (query: string, ...values: unknown[]) => Promise<unknown>;
  [delegate: string]: any;
}

export interface PinnedOutboxRow {
  id: string;
  tenantId: string;
  status: string;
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

/**
 * The outbox row a verified tracking token names.
 *
 * The token is an HMAC over this id, verified by the route before it gets here, so
 * the id is authenticated data rather than caller-chosen input.
 */
export function findOutboxRowForTracking(
  client: TransactionalClient,
  messageId: string
): Promise<PinnedOutboxRow | null> {
  return withPinnedSetting(client, COMM_TRACKING_SETTING, messageId, (tx) =>
    tx.commOutbox.findUnique({ where: { id: messageId }, select: { id: true, tenantId: true, status: true } })
  );
}

export interface PinnedWhatsAppMessage {
  id: string;
  tenantId: string;
  externalId: string | null;
}

/**
 * The WhatsApp message a delivery-status wamid names.
 *
 * The route verifies Meta's signature over the raw body before calling this. A wamid
 * is not a secret, so the pin is only as trustworthy as that check.
 */
export function findWhatsAppMessageByWamid(
  client: TransactionalClient,
  wamid: string
): Promise<PinnedWhatsAppMessage | null> {
  return withPinnedSetting(client, COMM_WAMID_SETTING, wamid, (tx) =>
    tx.whatsAppMessage.findFirst({
      where: { externalId: wamid },
      select: { id: true, tenantId: true, externalId: true },
    })
  );
}
