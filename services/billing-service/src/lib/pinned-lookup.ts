/**
 * Credential lookups for the public Stripe webhook.
 *
 * `/api/v1/webhooks/stripe` carries no JWT - the Stripe-Signature header is the
 * credential - so there is no tenant in the request and no `app.current_tenant_id` for
 * the policies to match. A plain read returns zero rows, the route answers 200 and
 * nothing happens; with the tenant-scoped client it would throw instead. Either way the
 * invoice is never marked paid and Stripe eventually stops retrying.
 *
 * Each lookup here runs on the RAW client, in ONE transaction that first binds a
 * transaction-local setting to the identifier Stripe gave us. The matching pin policy
 * (prisma/migrations/20261212180000_public_surface_policies) admits exactly the row that
 * identifier names, which is how the tenant is discovered. Every write afterwards goes
 * through runInTenantScope with that tenant, where tenant_isolation governs it.
 *
 * The pins are read-only (`WITH CHECK (false)`). Do not widen one to cover a write.
 * `set_config(..., true)` is transaction-local on purpose: a session-level SET would be
 * inherited by the next request on the pooled connection.
 */
export const STRIPE_INVOICE_SETTING = 'app.billing_stripe_invoice_id';
export const STRIPE_SUBSCRIPTION_SETTING = 'app.billing_stripe_sub_id';

export interface PinTransaction {
  $queryRawUnsafe: (query: string, ...values: unknown[]) => Promise<unknown>;
  [delegate: string]: any;
}

export interface PinClient {
  $transaction: <T>(fn: (tx: PinTransaction) => Promise<T>) => Promise<T>;
}

export interface PinnedInvoice {
  id: string;
  tenantId: string;
  status: string;
  /** finance's AR invoice for this billing invoice, when finance has issued it. */
  financeInvoiceId: string | null;
}

export interface PinnedSubscription {
  id: string;
  tenantId: string;
  status: string;
}

/**
 * Find the invoice a Stripe event names, across tenants.
 *
 * Returns null when no invoice carries that id - a webhook for an invoice this billing
 * database does not know about, which is a no-op rather than an error.
 */
export async function findInvoiceByStripeId(
  client: PinClient,
  stripeInvoiceId: string
): Promise<PinnedInvoice | null> {
  return client.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(
      'SELECT set_config($1, $2, true)',
      STRIPE_INVOICE_SETTING,
      stripeInvoiceId
    );
    const rows = (await tx.invoice.findMany({
      where: { stripeInvoiceId, deletedAt: null },
      select: { id: true, tenantId: true, status: true, financeInvoiceId: true },
      take: 1,
    })) as PinnedInvoice[];
    return rows[0] ?? null;
  });
}

/** Find the subscription a Stripe event names, across tenants. */
export async function findSubscriptionByStripeId(
  client: PinClient,
  stripeSubscriptionId: string
): Promise<PinnedSubscription | null> {
  return client.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(
      'SELECT set_config($1, $2, true)',
      STRIPE_SUBSCRIPTION_SETTING,
      stripeSubscriptionId
    );
    const rows = (await tx.subscription.findMany({
      where: { stripeSubId: stripeSubscriptionId, deletedAt: null },
      select: { id: true, tenantId: true, status: true },
      take: 1,
    })) as PinnedSubscription[];
    return rows[0] ?? null;
  });
}
