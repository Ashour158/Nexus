-- ============================================================================
-- nexus_sweeper: workflow-service's seven scheduled sweeps
-- ============================================================================
--
-- WHAT THE SWEEPS ARE. The paused-execution poller, the journey scheduler, the
-- schedule trigger, the rule scheduler, the delayed-action poller, the escalation
-- poller and the SLA scanner all ask a question no tenant can answer: which rows are
-- due, across everybody. Each reads its candidates as nexus_sweeper and does its claim
-- and its work inside the candidate's own tenant on the application role.
--
-- THE GRANT IS SELECT ON THE CANDIDATE TABLES AND NOTHING ELSE. Every claim is a
-- write (resumeAt, nextRunAt, status, the breach row) and must happen inside the
-- tenant's scope, where a crossed write is a policy violation rather than a silent
-- success.
--
-- THE POLICY is what lets the role see rows at all: RLS is on for these tables and a
-- policy that matches no setting admits nothing. Bound TO nexus_sweeper only, and
-- permissive, so it ORs with tenant_isolation rather than replacing it.
--
-- Idempotent: safe to re-run. Skips any table that is absent from this database.
-- ============================================================================

DO $$
DECLARE
  target text;
  policy_name text;
  granted int := 0;
  skipped int := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_sweeper') THEN
    RAISE EXCEPTION 'nexus_sweeper does not exist; apply 20261212000000_sweeper_role.sql first';
  END IF;

  FOREACH target IN ARRAY ARRAY[
    'AutomationRule',
    'WorkflowTemplate',
    'WorkflowExecution',
    'CommandJourneyEnrollment',
    'ScheduledAutomationAction',
    'SlaDefinition',
    'EscalationRule',
    'EscalationInstance'
  ] LOOP
    IF to_regclass('public.' || quote_ident(target)) IS NULL THEN
      skipped := skipped + 1;
      CONTINUE;
    END IF;

    policy_name := 'nexus_sweeper_' || lower(target);

    EXECUTE format('GRANT SELECT ON public.%I TO nexus_sweeper', target);

    IF EXISTS (
      SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = target AND policyname = policy_name
    ) THEN
      EXECUTE format('ALTER POLICY %I ON public.%I TO nexus_sweeper USING (true) WITH CHECK (true)', policy_name, target);
    ELSE
      EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO nexus_sweeper USING (true) WITH CHECK (true)', policy_name, target);
    END IF;

    IF NOT has_table_privilege('nexus_sweeper', 'public.' || quote_ident(target), 'SELECT') THEN
      RAISE EXCEPTION 'nexus_sweeper cannot SELECT from %; the grant did not take', target;
    END IF;
    IF has_table_privilege('nexus_sweeper', 'public.' || quote_ident(target), 'INSERT')
       OR has_table_privilege('nexus_sweeper', 'public.' || quote_ident(target), 'UPDATE')
       OR has_table_privilege('nexus_sweeper', 'public.' || quote_ident(target), 'DELETE') THEN
      RAISE EXCEPTION 'nexus_sweeper holds a write privilege on %; the sweeps claim inside the tenant', target;
    END IF;

    granted := granted + 1;
  END LOOP;

  RAISE NOTICE 'workflow sweeper: % table(s) granted SELECT with a role-bound policy, % not present', granted, skipped;
END $$;
