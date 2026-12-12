-- ============================================================================
-- Billing's public surface: read-only pins for the Stripe webhook
-- ============================================================================
--
-- /api/v1/webhooks/stripe is on isPublicRoute: Stripe has no JWT, and the
-- Stripe-Signature header is the credential. So the request carries no tenant, no
-- app.current_tenant_id is bound, and tenant_isolation admits nothing - the lookup
-- that finds the invoice would return zero rows and the invoice would never be marked
-- paid. With the tenant-scoped client it throws instead of returning nothing.
--
-- Each pin admits exactly the row the Stripe identifier names, and nothing else:
-- the policy compares a column to a transaction-local setting that lib/pinned-lookup.ts
-- binds inside one transaction before the read. The lookup discovers the tenant; every
-- write afterwards runs inside runInTenantScope({ tenantId }) on the application role,
-- where tenant_isolation governs it.
--
-- READ-ONLY: WITH CHECK (false), so nothing can be written inside a pinned transaction.
-- If a future webhook needs to write without knowing the tenant first, the answer is a
-- second lookup that discovers it, not a wider pin.
--
-- The functions read with current_setting(..., true) so a missing setting yields NULL
-- rather than an error, and NULL matches no row - a request that never bound a pin sees
-- nothing.
--
-- Idempotent: safe to re-run.
-- ============================================================================

CREATE OR REPLACE FUNCTION nexus_billing_stripe_invoice_id() RETURNS text
  LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.billing_stripe_invoice_id', true), '')
$$;

CREATE OR REPLACE FUNCTION nexus_billing_stripe_sub_id() RETURNS text
  LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.billing_stripe_sub_id', true), '')
$$;

DO $$
BEGIN
  IF to_regclass('public."Invoice"') IS NULL THEN
    RAISE EXCEPTION 'Invoice does not exist; the datamodel and this migration disagree';
  END IF;
  IF to_regclass('public."Subscription"') IS NULL THEN
    RAISE EXCEPTION 'Subscription does not exist; the datamodel and this migration disagree';
  END IF;

  EXECUTE 'ALTER TABLE "Invoice" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS billing_stripe_invoice_pin ON "Invoice"';
  EXECUTE 'CREATE POLICY billing_stripe_invoice_pin ON "Invoice" '
          'TO nexus_app USING ("stripeInvoiceId" = nexus_billing_stripe_invoice_id()) '
          'WITH CHECK (false)';

  EXECUTE 'ALTER TABLE "Subscription" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS billing_stripe_sub_pin ON "Subscription"';
  EXECUTE 'CREATE POLICY billing_stripe_sub_pin ON "Subscription" '
          'TO nexus_app USING ("stripeSubId" = nexus_billing_stripe_sub_id()) '
          'WITH CHECK (false)';
END $$;
