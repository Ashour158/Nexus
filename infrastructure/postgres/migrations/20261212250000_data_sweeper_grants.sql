-- ============================================================================
-- nexus_sweeper: data-service's scheduled-job and retention sweeps
-- ============================================================================
--
-- WHAT THE SWEEPS ARE. The job poller asks which scheduled jobs are due, and the
-- retention job asks which recycle-bin rows have expired. Neither question can be
-- answered inside a tenant, so the candidate ids are read as nexus_sweeper and
-- every run, delete and run-record happens inside the row's own tenant on the
-- application role.
--
-- THE GRANT IS SELECT ON THE TWO TABLES AND NOTHING ELSE. The deletes and the
-- ScheduledDataJob updates are the tenant's work, not the sweeper's: a sweeper
-- that writes is a cross-tenant writer with no policy in front of it.
--
-- THE POLICIES let the role see the rows at all: RLS is on for both and a policy
-- that matches no setting admits nothing. Bound TO nexus_sweeper only, and
-- permissive, so they OR with tenant_isolation rather than replacing it.
--
-- Idempotent: safe to re-run. Skips a table that is absent.
-- ============================================================================

DO $$
DECLARE
  sweeper_tables text[] := ARRAY['ScheduledDataJob', 'RecycleBinItem'];
  t text;
  policy_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_sweeper') THEN
    RAISE EXCEPTION 'nexus_sweeper does not exist; apply 20261212000000_sweeper_role.sql first';
  END IF;

  FOREACH t IN ARRAY sweeper_tables LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      RAISE NOTICE 'data sweeper: % is not present in this database; skipping', t;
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
      RAISE EXCEPTION 'nexus_sweeper holds a write privilege on %; both sweeps write inside the tenant', t;
    END IF;

    RAISE NOTICE 'data sweeper: % granted SELECT with a role-bound policy', t;
  END LOOP;
END $$;
