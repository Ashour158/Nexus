-- ============================================================================
-- nexus_sweeper: cadence-service's step runner
-- ============================================================================
--
-- WHY A SECOND FILE: 20261212000000_sweeper_role.sql declares the sweeper's surface
-- for blueprint, approval and comm. Adding cadence's tables to its array would make
-- this change and the comm one edit the same lines, so the grants live here instead.
-- Same role, same rules, one file per service that needs a sweep.
--
-- WHAT THE SWEEP IS: cadence's step runner has to find the StepExecutions that are
-- due. A tenant-scoped query cannot ask that question - a worker has no tenant bound -
-- so the runner reads through nexus_sweeper, gets the execution id and the owning
-- tenant, and then does every read and write that follows inside that tenant's scope
-- through the tenant-scoped client.
--
-- THE GRANTS ARE SELECT ON TWO TABLES AND NOTHING ELSE. StepExecution carries no
-- tenantId, so the runner joins CadenceEnrollment for it. The runner writes nothing as
-- the sweeper: the status, attempts and result columns are all updated later, in the
-- tenant's own scope, on the application role. If a future change needs the sweeper to
-- write, it needs a column-scoped UPDATE grant here and a sentence saying which
-- columns and why.
--
-- THE POLICY IS WHAT LETS THE ROLE SEE ROWS AT ALL. Both tables have row level
-- security enabled (StepExecution by 20261212150000_child_tables_inherit_tenant in
-- cadence-service, CadenceEnrollment by the catalog-derived loop), and a policy that
-- matches no setting admits nothing. These two permissive policies are bound TO
-- nexus_sweeper and to no other role, so they widen nothing for the application.
--
-- Idempotent: safe to re-run. Skips a table that is not present, the same way the
-- shared migration does, so it can run in a database that is only partly built.
-- ============================================================================

DO $$
DECLARE
  tables text[] := ARRAY['StepExecution', 'CadenceEnrollment'];
  name text;
  policy_name text;
  granted int := 0;
  skipped int := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_sweeper') THEN
    RAISE EXCEPTION 'nexus_sweeper does not exist; apply 20261212000000_sweeper_role.sql first';
  END IF;

  FOREACH name IN ARRAY tables
  LOOP
    IF to_regclass(format('public.%I', name)) IS NULL THEN
      skipped := skipped + 1;
      CONTINUE;
    END IF;

    EXECUTE format('GRANT SELECT ON public.%I TO nexus_sweeper', name);
    granted := granted + 1;

    policy_name := 'nexus_sweeper_' || lower(name);
    IF EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname = 'public' AND tablename = name AND policyname = policy_name
    ) THEN
      EXECUTE format('ALTER POLICY %I ON public.%I TO nexus_sweeper USING (true) WITH CHECK (true)', policy_name, name);
    ELSE
      EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO nexus_sweeper USING (true) WITH CHECK (true)', policy_name, name);
    END IF;

    IF NOT has_table_privilege('nexus_sweeper', format('public.%I', name), 'SELECT') THEN
      RAISE EXCEPTION 'nexus_sweeper cannot SELECT from %; the grant did not take', name;
    END IF;
    IF has_table_privilege('nexus_sweeper', format('public.%I', name), 'UPDATE')
       OR has_table_privilege('nexus_sweeper', format('public.%I', name), 'DELETE')
       OR has_table_privilege('nexus_sweeper', format('public.%I', name), 'INSERT') THEN
      RAISE EXCEPTION 'nexus_sweeper holds a write privilege on %; the sweep reads only', name;
    END IF;
  END LOOP;

  RAISE NOTICE 'cadence sweeper: % table(s) granted SELECT, % not present', granted, skipped;
END $$;
