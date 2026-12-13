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

-- ---------------------------------------------------------------------------
-- nexus_active_tenants(source_table text): the tenant ids present in one table.
--
-- Why this exists. A cross-tenant sweep has no way to discover which tenants to
-- scan, and it must not have one through a wrapper that switches RLS off: outside a
-- bound request nexus_current_tenant() is NULL, so every tenant_isolation policy
-- matches nothing, the scan returns zero rows and raises nothing, and the sweep
-- reports success having examined nothing. This function is the one deliberate
-- cross-tenant read in that path, and it returns tenant ids and nothing else - no
-- row ids, no row data, no caller-chosen predicate, and the table is a name that
-- must exist and must carry "tenantId".
--
-- The source table is a parameter rather than a fixed name because the caller has
-- to enumerate the tenants that can have work in the table it is about to sweep. A
-- tenant with no rows there needs no pass, and a shared fixed source would either
-- miss tenants or hand every service a dependency on a table it does not own.
--
-- Supersedes services/ticket-service/prisma/migrations/20261212090000_nexus_active_tenants,
-- which defined a zero-argument version sourced from "Ticket". That file is left in
-- place on purpose - history that changes under a running stack is worse than a
-- duplicate - and the DROP below is what makes the old one a no-op here. This file
-- runs before `prisma migrate deploy` (scripts/migrate-all.sh) and again inside
-- apply-rls.sh, so it is installed both before a fresh host's service migrations and
-- after them, which is what leaves exactly one definition behind.
--
-- Privilege boundary:
--   * SECURITY DEFINER with a pinned search_path. Without one, a SECURITY DEFINER
--     function is a privilege-escalation primitive.
--   * The caller cannot inject SQL: the table name is resolved with to_regclass on a
--     quoted identifier and the only dynamic statement is built from that regclass.
--   * EXECUTE is revoked from PUBLIC, which a new function holds by default, and
--     granted to the application roles that exist at the time.
DROP FUNCTION IF EXISTS public.nexus_active_tenants();

CREATE OR REPLACE FUNCTION public.nexus_active_tenants(source_table text)
RETURNS TABLE (tenant_id text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  rel regclass;
BEGIN
  rel := to_regclass(format('public.%I', source_table));
  IF rel IS NULL THEN
    RAISE EXCEPTION 'nexus_active_tenants: table %.% does not exist', 'public', source_table;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute a
    WHERE a.attrelid = rel AND a.attname = 'tenantId' AND a.attnum > 0 AND NOT a.attisdropped
  ) THEN
    RAISE EXCEPTION 'nexus_active_tenants: table %.% has no "tenantId" column', 'public', source_table;
  END IF;
  RETURN QUERY EXECUTE format(
    'SELECT DISTINCT t."tenantId"::text FROM %s AS t WHERE t."tenantId" IS NOT NULL ORDER BY 1', rel
  );
END;
$$;

REVOKE ALL ON FUNCTION public.nexus_active_tenants(text) FROM PUBLIC;

DO $$
DECLARE
  app_role text;
BEGIN
  FOR app_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('nexus_app', 'nexus')
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.nexus_active_tenants(text) TO %I', app_role);
  END LOOP;
END $$;

-- Assert the end state: exactly one function of this name, with the argument list this
-- file creates, and the old zero-argument copy gone. A host that kept both would have
-- two ways to ask the same question and two answers to keep in step.
DO $$
DECLARE
  n int;
BEGIN
  SELECT count(*) INTO n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
   WHERE s.nspname = 'public' AND p.proname = 'nexus_active_tenants';
  IF n <> 1 THEN
    RAISE EXCEPTION 'nexus_active_tenants: expected exactly one definition, found %', n;
  END IF;
  IF to_regprocedure('public.nexus_active_tenants(text)') IS NULL THEN
    RAISE EXCEPTION 'nexus_active_tenants(text) missing after this migration; it did not take';
  END IF;
END $$;
