-- ============================================================================
-- The tenant session functions, on their own
-- ============================================================================
--
-- WHY THIS IS A SEPARATE MIGRATION. These two functions are the vocabulary every
-- tenant policy in this repository is written in: `nexus_current_tenant()` reads the
-- session's tenant, `nexus_cross_tenant()` is the single greppable opt-out. They used
-- to be created inside 20261210120000_tenant_isolation_rls.sql, which derives its
-- table list from the catalog and therefore REFUSES to run on a schema with no
-- tables ("schema public has no tables, so this migration would create no policy").
--
-- That made them unavailable at the one moment they are needed. A service migration
-- that creates a policy of its own - approval-service's ApprovalStep policy is the
-- first - references both functions, and it runs during `prisma migrate deploy`,
-- which on a fresh host happens BEFORE any posture is applied. Measured on a fresh
-- database with the old ordering:
--
--   prisma migrate deploy            -> ERROR: function nexus_cross_tenant() does not exist
--   role created, then migrate       -> same 42883
--   functions created, then migrate  -> applies, ApprovalStep policy bound TO nexus_app
--
-- The same knot appeared in CI, where it surfaced first as 42704 (role) and then as
-- 42883 (function). Fixing either one alone only moved the failure. So the functions
-- move here, with no table dependency and no ordering requirement beyond "before
-- anything that writes a policy", and both the production order (scripts/db/apply-rls.sh)
-- and the harnesses apply THIS file rather than growing their own copy.
--
-- IDEMPOTENT: CREATE OR REPLACE throughout, so an existing database picks this up on
-- the next deploy and a re-run changes nothing.
-- ============================================================================

-- Current tenant for this transaction. NULL when unset -> policies match nothing.
CREATE OR REPLACE FUNCTION public.nexus_current_tenant() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '')
$$;

-- Explicit cross-tenant opt-out, set only inside declared cross-tenant work.
CREATE OR REPLACE FUNCTION public.nexus_cross_tenant() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.cross_tenant', true), 'off') IN ('on', 'true', '1')
$$;

-- The legacy name, kept working for older policies but reading the setting the
-- application actually sets.
CREATE OR REPLACE FUNCTION public.current_tenant_id() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT public.nexus_current_tenant()
$$;

-- Assert the definitions exist and are callable, so a host that skipped this file
-- fails here rather than at the first policy that names them.
DO $$
BEGIN
  IF to_regprocedure('public.nexus_current_tenant()') IS NULL
     OR to_regprocedure('public.nexus_cross_tenant()') IS NULL
     OR to_regprocedure('public.current_tenant_id()') IS NULL THEN
    RAISE EXCEPTION 'tenant functions missing after this migration; it did not take';
  END IF;
END $$;
