-- ============================================================================
-- The sweeper's grants and policies: what the role may read, per table
-- ============================================================================
--
-- WHY THIS IS IN INSTALL_COMMON AND NOT INSTALL_ROLE. Everything here is about
-- tables: it grants SELECT on a named list, creates a permissive policy per
-- table, and enables row level security on each one. Enabling RLS with only a
-- sweeper policy is a blackout for the application role, so this file must run
-- AFTER 20261210120000_tenant_isolation_rls.sql has given nexus_app its own
-- policy - and that migration is the first entry in INSTALL_COMMON. In a posture
-- that installs no policies there is nothing here for a cross-tenant read to
-- respect, so this file does not run at all, and the sweeps log that they did not
-- start rather than running against a database that enforces nothing.
--
-- HOW A SWEEP DECLARES WHAT IT USES. `createCrossTenantClient` in
-- @nexus/service-utils takes a required `purpose` and a required `tables` list
-- with per-table privileges, and at startup it runs `has_table_privilege` for
-- each. A sweep whose declaration and this grant list disagree fails to start
-- rather than breaching nothing at three in the morning. So this array and that
-- call site are two halves of one statement, and a reviewer reads them together.
--
-- ADDING A TABLE. Append it to the array below with exactly the privileges the
-- sweep uses, and add it to that sweep's `tables` declaration in the same change.
-- The file is applied to each database in turn and skips the tables that are not
-- in that one, so one file serves every service without granting either anything
-- in the other's database.
-- A table added here without a declaration is reach the code does not record; a
-- declaration without a grant is a sweep that will not start.
--
-- IDEMPOTENT: every statement re-asserts rather than assuming.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- The declared surface. One row per (table, privilege). A sweep adds its tables
-- here and to its createCrossTenantClient call in the same change.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  -- Table-wide SELECT only. A sweep's reads are `findMany` with no select list,
  -- so they need every column.
  selects text[] := ARRAY[
    -- blueprint-service: the SLA breach scan
    'BlueprintRecordState', 'BlueprintTransition',
    -- approval-service: the escalation sweep
    'ApprovalRequest', 'ApprovalStep',
    -- comm-service: the outbox drain and the sequence-step advance. Both read
    -- only to find WHICH tenants have work (`groupBy tenantId`); every row they
    -- then touch is written tenant by tenant through the scoped client, so
    -- SELECT is the whole of their reach.
    'CommOutbox', 'SequenceEnrollment'
  ];
  -- Column-scoped UPDATE, as JSON rather than text[][] because the rows are not
  -- the same length and Postgres rejects a ragged multidimensional array literal.
  --
  -- BlueprintRecordState: the poller's only write is the claim in
  -- sla-poller.ts, `updateMany({ data: { slaBreached, slaBreachedAt } })`, and
  -- Prisma's @updatedAt adds updatedAt to that SET clause. Granting the table
  -- instead would let the sweeper rewrite a record's stage, playbook or tenant.
  --
  -- ApprovalRequest / ApprovalStep: the escalation sweep sets the request to
  -- ESCALATED and skips its pending steps. updatedAt is there for the same
  -- @updatedAt reason.
  updates jsonb := '[
    {"table": "BlueprintRecordState", "columns": ["slaBreached", "slaBreachedAt", "updatedAt"]},
    {"table": "ApprovalRequest",     "columns": ["status", "updatedAt"]},
    {"table": "ApprovalStep",        "columns": ["status"]}
  ]'::jsonb;
  name text;
  entry jsonb;
  col text;
  granted int := 0;
  skipped int := 0;
BEGIN
  FOREACH name IN ARRAY selects
  LOOP
    IF to_regclass(format('public.%I', name)) IS NULL THEN skipped := skipped + 1; CONTINUE; END IF;
    EXECUTE format('GRANT SELECT ON public.%I TO nexus_sweeper', name);
    granted := granted + 1;
  END LOOP;

  FOR entry IN SELECT value FROM jsonb_array_elements(updates)
  LOOP
    IF to_regclass(format('public.%I', entry->>'table')) IS NULL THEN skipped := skipped + 1; CONTINUE; END IF;
    FOR col IN SELECT jsonb_array_elements_text(entry->'columns')
    LOOP
      EXECUTE format('GRANT UPDATE (%I) ON public.%I TO nexus_sweeper', col, entry->>'table');
      granted := granted + 1;
    END LOOP;
  END LOOP;

  RAISE NOTICE 'nexus_sweeper: % grant(s) applied, % table(s) not present in this database', granted, skipped;
END $$;

-- ----------------------------------------------------------------------------
-- One permissive policy per declared table, bound to nexus_sweeper and to no
-- other role. `FOR ALL TO nexus_sweeper` rather than a separate policy per
-- command: the grants above already decide which commands the role may run, and
-- two places deciding that is two places to disagree.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  -- Every table a sweep reads needs a permissive policy bound to nexus_sweeper as well
  -- as its grant: RLS is on for all of them and no tenant setting is bound in a
  -- worker, so a granted table with no sweeper policy reads as empty. comm's two were
  -- granted above and missing here, which made the outbox drain and the sequence-step
  -- advance return nothing - measured, not inferred: with the grant and no policy,
  -- `set role nexus_sweeper; select count(*) from "CommOutbox"` returned 0 with two
  -- rows present.
  tables text[] := ARRAY['BlueprintRecordState', 'BlueprintTransition', 'ApprovalRequest', 'ApprovalStep', 'CommOutbox', 'SequenceEnrollment'];
  name text;
  policy_name text;
BEGIN
  FOREACH name IN ARRAY tables
  LOOP
    IF to_regclass(format('public.%I', name)) IS NULL THEN
      CONTINUE;
    END IF;
    policy_name := 'nexus_sweeper_' || lower(name);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', name);
    IF EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = name AND policyname = policy_name
    ) THEN
      EXECUTE format('ALTER POLICY %I ON public.%I TO nexus_sweeper USING (true) WITH CHECK (true)', policy_name, name);
      RAISE NOTICE 'sweeper policy on "%" re-asserted', name;
    ELSE
      EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO nexus_sweeper USING (true) WITH CHECK (true)', policy_name, name);
      RAISE NOTICE 'created sweeper policy on "%" (nexus_sweeper only)', name;
    END IF;

    -- Enabling RLS with only a sweeper policy is a blackout, not a protection: the
    -- application role then sees nothing at all. That is what happened to
    -- ApprovalStep, whose only policy was this one, and it is the mirror of the comm
    -- finding (a grant with no policy, which read as empty for the sweeper). So the
    -- migration now refuses to leave a table in that state: every table it enables
    -- RLS on must also carry a policy the application role can use.
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies p
       WHERE p.schemaname = 'public'
         AND p.tablename = name
         AND ('nexus_app'::name = ANY(p.roles) OR 'public'::name = ANY(p.roles))
    ) THEN
      RAISE EXCEPTION
        'enabling RLS on % with only a sweeper policy blacks out the application role; give it an application-side policy (derived through its parent) in the same change',
        name;
    END IF;
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- The one inventory check that is about tables: no policy on a declared table may
-- be granted to PUBLIC. That is the slip that would widen every role at once and
-- make the role list meaningless.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  public_policy text;
BEGIN
  SELECT string_agg(tablename || '.' || policyname, ', ') INTO public_policy
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('BlueprintRecordState', 'BlueprintTransition', 'ApprovalRequest', 'ApprovalStep')
    AND (roles IS NULL OR 'public' = ANY (roles));
  IF public_policy IS NOT NULL THEN
    RAISE EXCEPTION 'these policies are granted to PUBLIC: %. A PUBLIC policy applies to nexus_app too, which is the opposite of a role-bound grant', public_policy;
  END IF;
  RAISE NOTICE 'nexus_sweeper: no policy on a declared table is granted to PUBLIC';
END $$;
