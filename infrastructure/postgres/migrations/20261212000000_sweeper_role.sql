-- ============================================================================
-- The sweeper role itself: one plain login role, no attributes, no members
-- ============================================================================
--
-- WHY THIS IS IN INSTALL_ROLE AND NOT INSTALL_COMMON. apply-rls.sh applies
-- INSTALL_ROLE in every posture that installs roles - role-only, policies and
-- enforced - while INSTALL_COMMON runs only where tenant isolation is installed.
-- The role is needed wherever a service might connect as it, role-only included,
-- so it belongs in the list that always runs. Its GRANTS and per-table policies
-- do not: they are only meaningful once tenant_isolation exists, so they live in
-- 20261212000010_sweeper_table_grants.sql, in INSTALL_COMMON, after it.
--
-- This file used to sit in INSTALL_COMMON, and a comment claimed role-only
-- installed it. It did not. Nothing noticed until a password was set for a role
-- that had never been created, and the cold start gate stopped at
-- 'ERROR: role "nexus_sweeper" does not exist'.
--
-- WHAT IT IS. `nexus_sweeper`, a NOBYPASSRLS login role whose cross-tenant reach
-- is a permissive policy on a NAMED LIST of tables, granted in the companion
-- file. Role-bound, not flag-bound, for the same reason as `nexus_relay`: a role
-- cannot be adopted by a statement, so a careless or compromised query cannot
-- grant itself this.
--
-- ONE ROLE, ONE DATABASE. `nexus_sweeper` is a cluster-wide object, but its reach
-- is not: every service that sweeps connects with its OWN `SWEEPER_DATABASE_URL`
-- pointing at its own database, and the grants are made in the database the
-- companion file runs against. The union that matters is the union of the sweeps
-- in THIS database, not every sweep in the fleet.
--
-- IDEMPOTENT: every statement re-asserts rather than assuming.
--
-- FAIL LOUD: if the role somehow carries BYPASSRLS, this aborts by name. That
-- attribute would give it every table, which is the opposite of what this is.
-- ============================================================================


DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_sweeper') THEN
    CREATE ROLE nexus_sweeper LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
    RAISE NOTICE 'created role nexus_sweeper (owns nothing; its cross-tenant access is granted per table in 20261212000010_sweeper_table_grants.sql)';
  ELSE
    ALTER ROLE nexus_sweeper NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    RAISE NOTICE 'role nexus_sweeper already exists; attributes re-asserted';
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_sweeper' AND rolbypassrls) THEN
    RAISE EXCEPTION 'nexus_sweeper has BYPASSRLS. Its cross-tenant access is meant to be the per-table policies in 20261212000010_sweeper_table_grants.sql, which name their tables: ALTER ROLE nexus_sweeper NOBYPASSRLS and re-run';
  END IF;
END $$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO nexus_sweeper', current_database());
END $$;

GRANT USAGE ON SCHEMA public TO nexus_sweeper;

-- ----------------------------------------------------------------------------
-- ----------------------------------------------------------------------------
-- The inventory checks that are about the ROLE, not about tables. Copied from the
-- relay pair (20261210120300/310) because they are the reviewed form of "the role
-- is exactly what we said and nothing more". The check that no policy on a
-- declared table is granted to PUBLIC lives with those policies, in the grants
-- file, because in a posture with no policies it would assert about nothing.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  extra text;
  member text;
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

  RAISE NOTICE 'nexus_sweeper role inventory verified: no extra attribute, owns nothing, no members';
END $$;

-- The role's password is set from NEXUS_SWEEPER_DB_PASSWORD by
-- scripts/db/apply-rls.sh, in every posture, because this file creates the role in
-- every posture that installs roles. A role created here has no password until
-- something sets one, and a role with no password is a sweep that cannot log in.
-- apply-rls.sh now does that beside the two ALTER ROLE statements for nexus_app
-- and nexus_relay, and refuses to run at all when the value is empty, so a stack
-- missing it stops at the posture step instead of coming up with five sweeps
-- that only log. (This paragraph described a mechanism that did not exist when
-- it was written; it exists now, which is why the sentence above is true.)
