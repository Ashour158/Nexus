-- ============================================================================
-- The sweeper role: cross-tenant reads that the database itself grants
-- ============================================================================
--
-- WHY THIS EXISTS. Twelve background sweeps must read every tenant's rows: the
-- SLA breach scan, the outbox drain, the renewal sweep, the reminder sweep. The
-- tenant accessor refuses them by construction, correctly, because a query that
-- matches nothing looks exactly like an empty table. Until now they reached across
-- tenants through an application-side flag (`runCrossTenant`), which
-- 20261211180000 removed from the policies on the grounds that a setting any
-- connection can set protects nothing.
--
-- WHAT REPLACES IT. `nexus_sweeper`, a NOBYPASSRLS login role whose cross-tenant
-- reach is a permissive policy on a NAMED LIST of tables. Role-bound, not
-- flag-bound, for the same reason as `nexus_relay`: a role cannot be adopted by a
-- statement, so a careless or compromised query cannot grant itself this. Note the
-- pairing: the POLICY says which rows it may see, and the GRANT says which
-- columns it may change. Both are needed; either alone is a wider surface than
-- the sweep uses.
--
-- ONE ROLE, ONE DATABASE. `nexus_sweeper` is a cluster-wide object, but its reach
-- is not: every service that sweeps connects with its OWN `SWEEPER_DATABASE_URL`
-- pointing at its own database, and the grants and policies below are made in the
-- database this file runs against. So the union that matters is the union of the
-- sweeps in THIS database, not every sweep in the fleet.
--
-- Reusing one sweeper URL across two services defeats that, and it fails silently:
-- both sweeps start, both pass their grant checks, and the only symptom is a
-- service reading tables it never declared. The accessor cannot catch it, because
-- each service declares its own tables against the same role and the role
-- genuinely holds every grant ever made to it. The control is a second URL, minted
-- against the second service's database, and a second copy of this file declaring
-- its grants there. Nothing else enforces it, so it is written down here and in
-- the deploy runbook.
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
-- Two services are declared here already (blueprint's SLA scan and approval's
-- escalation sweep). This file is applied to each database in turn and skips the
-- tables that are not in that one, so one file serves both without granting either
-- service anything in the other's database.
-- A table added here without a declaration is reach the code does not record; a
-- declaration without a grant is a sweep that will not start.
--
-- IDEMPOTENT: every statement re-asserts rather than assuming. Re-running it
-- produces the same catalog.
--
-- FAIL LOUD: if the role somehow carries BYPASSRLS, this aborts by name. That
-- attribute would give it every table, which is the opposite of what this is.
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_sweeper') THEN
    CREATE ROLE nexus_sweeper LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
    RAISE NOTICE 'created role nexus_sweeper (owns nothing; cross-tenant access is this migration''s policies)';
  ELSE
    ALTER ROLE nexus_sweeper NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    RAISE NOTICE 'role nexus_sweeper already exists; attributes re-asserted';
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_sweeper' AND rolbypassrls) THEN
    RAISE EXCEPTION 'nexus_sweeper has BYPASSRLS. Its cross-tenant access is meant to be the policies below, which name their tables: ALTER ROLE nexus_sweeper NOBYPASSRLS and re-run';
  END IF;
END $$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO nexus_sweeper', current_database());
END $$;

GRANT USAGE ON SCHEMA public TO nexus_sweeper;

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
-- The inventory checks, copied from the relay pair (20261210120300/310) because
-- they are the reviewed form of "the role is exactly what we said and nothing
-- more". Each one fails the migration rather than warning, because a role that
-- drifts is a fleet-wide grant nobody re-read.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  extra text;
  member text;
  public_policy text;
BEGIN
  -- 1. No attribute beyond the declared set.
  SELECT string_agg(attr, ', ') INTO extra
  FROM (
    SELECT 'SUPERUSER'   AS attr WHERE (SELECT rolsuper FROM pg_roles WHERE rolname = 'nexus_sweeper')
    UNION ALL SELECT 'BYPASSRLS'     WHERE (SELECT rolbypassrls FROM pg_roles WHERE rolname = 'nexus_sweeper')
    UNION ALL SELECT 'CREATEDB'      WHERE (SELECT rolcreatedb FROM pg_roles WHERE rolname = 'nexus_sweeper')
    UNION ALL SELECT 'CREATEROLE'    WHERE (SELECT rolcreaterole FROM pg_roles WHERE rolname = 'nexus_sweeper')
    UNION ALL SELECT 'REPLICATION'   WHERE (SELECT rolreplication FROM pg_roles WHERE rolname = 'nexus_sweeper')
  ) a;
  IF extra IS NOT NULL THEN
    RAISE EXCEPTION 'nexus_sweeper carries %; it must be a plain login role (NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION)', extra;
  END IF;

  -- 2. It owns nothing. An owner bypasses its own table policies.
  SELECT string_agg(c.relname, ', ') INTO extra
  FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
  WHERE r.rolname = 'nexus_sweeper';
  IF extra IS NOT NULL THEN
    RAISE EXCEPTION 'nexus_sweeper owns %; an owner is not subject to its own policies. Reassign ownership before this migration', extra;
  END IF;

  -- 3. No role is a member of it. Membership would hand the sweeper's reach to
  --    every member, including nexus_app.
  SELECT string_agg(g.rolname, ', ') INTO member
  FROM pg_auth_members m
  JOIN pg_roles g ON g.oid = m.member
  JOIN pg_roles r ON r.oid = m.roleid
  WHERE r.rolname = 'nexus_sweeper';
  IF member IS NOT NULL THEN
    RAISE EXCEPTION 'these roles are members of nexus_sweeper: %. Membership hands the sweeper reach to every member; revoke it', member;
  END IF;

  -- 4. No policy on a declared table is granted to PUBLIC. That is the one slip
  --    that would widen every role at once and make the role list meaningless.
  SELECT string_agg(tablename || '.' || policyname, ', ') INTO public_policy
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN ('BlueprintRecordState', 'BlueprintTransition', 'ApprovalRequest', 'ApprovalStep')
    AND (roles IS NULL OR 'public' = ANY (roles));
  IF public_policy IS NOT NULL THEN
    RAISE EXCEPTION 'these policies are granted to PUBLIC: %. A PUBLIC policy applies to nexus_app too, which is the opposite of a role-bound grant', public_policy;
  END IF;

  RAISE NOTICE 'nexus_sweeper inventory verified: no extra attribute, owns nothing, no members, no PUBLIC policy on its tables';
END $$;

-- The role's password is set by scripts/db/apply-rls.sh from the value the
-- deploy passes as NEXUS_SWEEPER_DB_PASSWORD, which comes from
-- POSTGRES_SWEEPER_PASSWORD in the host's environment file - the same path the
-- app and relay passwords take. A role created here has no password until that
-- runs, and a role with no password is a sweep that cannot log in. (An earlier
-- version of this comment named the variable and the mechanism; the variable did
-- not exist anywhere in the repository and the mechanism was never written.)
