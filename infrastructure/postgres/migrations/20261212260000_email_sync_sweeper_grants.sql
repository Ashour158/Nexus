-- ============================================================================
-- nexus_sweeper: email-sync-service's mail and calendar pollers
-- ============================================================================
--
-- WHAT THE SWEEPS ARE. Both pollers ask which mailboxes and calendars are enabled
-- for sync - a question no tenant can answer. They read the connection ids as
-- nexus_sweeper and sync each one inside its own tenant, on the application role,
-- where the connection row and its encrypted tokens are visible.
--
-- THE GRANT IS SELECT ON THE TWO CONNECTION TABLES AND NOTHING ELSE. The sweeper
-- reads the id and tenantId columns only; the token columns are read by the
-- tenant-scoped client inside the tenant's own session, never by the sweeper.
--
-- THE POLICIES let the role see the rows at all: RLS is on for both and a policy
-- that matches no setting admits nothing. Bound TO nexus_sweeper only, and
-- permissive, so they OR with tenant_isolation rather than replacing it.
--
-- Idempotent: safe to re-run. Skips a table that is absent.
-- ============================================================================

DO $$
DECLARE
  sweeper_tables text[] := ARRAY['EmailConnection', 'CalendarConnection'];
  t text;
  policy_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_sweeper') THEN
    RAISE EXCEPTION 'nexus_sweeper does not exist; apply 20261212000000_sweeper_role.sql first';
  END IF;

  FOREACH t IN ARRAY sweeper_tables LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      RAISE NOTICE 'email-sync sweeper: % is not present in this database; skipping', t;
      CONTINUE;
    END IF;

    EXECUTE format('GRANT SELECT ON public.%I TO nexus_sweeper', t);

    policy_name := 'nexus_sweeper_' || lower(t);
    IF EXISTS (
      SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t AND policyname = policy_name
    ) THEN
      EXECUTE format('ALTER POLICY %I ON public.%I TO nexus_sweeper USING (true) WITH CHECK (true)', policy_name, t);
    ELSE
      EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO nexus_sweeper USING (true) WITH CHECK (true)', policy_name, t);
    END IF;

    IF NOT has_table_privilege('nexus_sweeper', format('public.%I', t), 'SELECT') THEN
      RAISE EXCEPTION 'nexus_sweeper cannot SELECT from %; the grant did not take', t;
    END IF;
    IF has_table_privilege('nexus_sweeper', format('public.%I', t), 'INSERT')
       OR has_table_privilege('nexus_sweeper', format('public.%I', t), 'UPDATE')
       OR has_table_privilege('nexus_sweeper', format('public.%I', t), 'DELETE') THEN
      RAISE EXCEPTION 'nexus_sweeper holds a write privilege on %; the sync writes inside the tenant', t;
    END IF;

    RAISE NOTICE 'email-sync sweeper: % granted SELECT with a role-bound policy', t;
  END LOOP;
END $$;
