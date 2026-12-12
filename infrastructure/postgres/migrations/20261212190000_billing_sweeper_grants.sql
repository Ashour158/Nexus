-- ============================================================================
-- nexus_sweeper: billing-service's subscription poller
-- ============================================================================
--
-- WHY A SECOND FILE: 20261212000000_sweeper_role.sql declares the sweeper's surface for
-- blueprint, approval and comm. Billing's table goes here so the two changes do not edit
-- the same lines. Same role, same rules.
--
-- WHAT THE SWEEP IS: the subscription poller has to find which tenants have renewals,
-- trial conversions or dunning due. A tenant-scoped query cannot ask that question - a
-- worker has no tenant bound - so the poller reads through nexus_sweeper, gets the
-- tenant ids, and then runs every pass inside one tenant's scope through the
-- tenant-scoped client.
--
-- THE GRANT IS SELECT ON "Subscription" AND NOTHING ELSE. The poller writes nothing as
-- the sweeper: invoices, payments and subscription updates all happen later, in the
-- tenant's own scope, on the application role.
--
-- THE POLICY IS WHAT LETS THE ROLE SEE ROWS AT ALL: RLS is on for "Subscription" (the
-- catalog-derived loop), and a policy that matches no setting admits nothing. This one
-- is bound TO nexus_sweeper and no other role, so it widens nothing for the application.
-- It is permissive, so it ORs with tenant_isolation rather than replacing it.
--
-- Idempotent: safe to re-run. Skips the table if it is absent.
-- ============================================================================

DO $$
DECLARE
  policy_name text := 'nexus_sweeper_subscription';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_sweeper') THEN
    RAISE EXCEPTION 'nexus_sweeper does not exist; apply 20261212000000_sweeper_role.sql first';
  END IF;

  IF to_regclass('public."Subscription"') IS NULL THEN
    RAISE NOTICE 'billing sweeper: "Subscription" is not present in this database; nothing to grant';
    RETURN;
  END IF;

  EXECUTE 'GRANT SELECT ON public."Subscription" TO nexus_sweeper';

  IF EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'Subscription' AND policyname = policy_name
  ) THEN
    EXECUTE format('ALTER POLICY %I ON public."Subscription" TO nexus_sweeper USING (true) WITH CHECK (true)', policy_name);
  ELSE
    EXECUTE format('CREATE POLICY %I ON public."Subscription" FOR ALL TO nexus_sweeper USING (true) WITH CHECK (true)', policy_name);
  END IF;

  IF NOT has_table_privilege('nexus_sweeper', 'public."Subscription"', 'SELECT') THEN
    RAISE EXCEPTION 'nexus_sweeper cannot SELECT from "Subscription"; the grant did not take';
  END IF;
  IF has_table_privilege('nexus_sweeper', 'public."Subscription"', 'UPDATE')
     OR has_table_privilege('nexus_sweeper', 'public."Subscription"', 'DELETE')
     OR has_table_privilege('nexus_sweeper', 'public."Subscription"', 'INSERT') THEN
    RAISE EXCEPTION 'nexus_sweeper holds a write privilege on "Subscription"; the sweep reads only';
  END IF;

  RAISE NOTICE 'billing sweeper: "Subscription" granted SELECT with a role-bound policy';
END $$;
