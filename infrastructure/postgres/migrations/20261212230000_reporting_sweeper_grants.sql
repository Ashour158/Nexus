-- ============================================================================
-- nexus_sweeper: reporting-service's scheduled-report runner
-- ============================================================================
--
-- WHAT THE SWEEP IS. One runner processes three schedule tables
-- ("ReportSchedule", "DefinitionReportSchedule", "BiReportSchedule"). Each asks
-- the same cross-tenant question - which schedules are due now - which no tenant
-- can answer, so the due ids are read as nexus_sweeper and every run, delivery
-- and nextRunAt advance happens inside that schedule's own tenant on the
-- application role.
--
-- THE GRANT IS SELECT ON THE THREE SCHEDULE TABLES AND NOTHING ELSE, including
-- no SELECT on the report tables they point at: the runner reads the full row
-- (with its report) inside the tenant's scope, where the policies can see it.
--
-- THE POLICIES let the role see the rows at all: RLS is on for all three and a
-- policy that matches no setting admits nothing. Each is bound TO nexus_sweeper
-- and no other role, and each is permissive, so it ORs with tenant_isolation.
--
-- Idempotent: safe to re-run. Skips a table that is absent.
-- ============================================================================

DO $$
DECLARE
  sweeper_tables text[] := ARRAY['ReportSchedule', 'DefinitionReportSchedule', 'BiReportSchedule'];
  t text;
  policy_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_sweeper') THEN
    RAISE EXCEPTION 'nexus_sweeper does not exist; apply 20261212000000_sweeper_role.sql first';
  END IF;

  FOREACH t IN ARRAY sweeper_tables LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      RAISE NOTICE 'reporting sweeper: % is not present in this database; skipping', t;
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
      RAISE EXCEPTION 'nexus_sweeper holds a write privilege on %; the runner advances nextRunAt inside the tenant', t;
    END IF;

    RAISE NOTICE 'reporting sweeper: % granted SELECT with a role-bound policy', t;
  END LOOP;
END $$;
