-- ============================================================================
-- Tenant isolation enforced by PostgreSQL Row-Level Security
-- ============================================================================
--
-- WHY: application-level scoping (Prisma middleware / extensions) is the first
-- line of defence, but it is code. One forgotten `where: { tenantId }`, one raw
-- query, one new service that forgets the extension, and tenant A reads tenant
-- B's pipeline. Postgres policies cannot be forgotten: they apply to every
-- statement from a non-owner role, including raw SQL and `psql`.
--
-- WHAT THIS FIXES IN THE EXISTING 2025 MIGRATION
--   1. `current_tenant_id()` read `app.current_tenant`, while the application
--      helper (packages/security/src/rls.ts) sets `app.current_tenant_id`. The
--      two names never matched, so every existing policy compared a column to
--      NULL and matched nothing.
--   2. No `FORCE ROW LEVEL SECURITY`. Policies do NOT apply to the table owner,
--      and the application connects as the owner (`nexus`) which is also a
--      SUPERUSER in the stock postgres image. RLS was therefore a no-op even if
--      the setting name had been right. `--enforce` adds FORCE, and
--      20261210120200_app_role.sql creates a non-superuser role to connect as.
--   3. Only ~30 hand-listed tables were covered. Tables added since (DealRoom,
--      custom fields, consent, quotas, sessions, api keys, ...) had no policy at
--      all. This migration derives the table list from the catalog instead of a
--      hand-maintained list, so it cannot drift.
--
-- SAFETY
--   * Idempotent: safe to re-run on every deploy.
--   * Fail-closed: with no tenant in the session, a policy matches nothing and
--     an INSERT is rejected ("new row violates row-level security policy").
--     A query that forgot its tenant filter returns zero rows instead of
--     everything.
--   * Cross-tenant work (relayers, sweeps, retention) must set
--     `app.cross_tenant = 'on'` inside its transaction; that is the single
--     greppable escape hatch (see withCrossTenantSession in @nexus/security).
--   * FORCE is applied only when the operator opts in
--     (PGOPTIONS='-c nexus.force_rls=on'), because forcing RLS while the
--     application still connects as a SUPERUSER silently changes nothing, and
--     forcing it after the app is switched to a non-owner role without the
--     session setting wired would empty every list in the product.
-- ============================================================================

-- Current tenant for this transaction. NULL when unset → policies match nothing.
CREATE OR REPLACE FUNCTION nexus_current_tenant() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '')
$$;

-- Explicit cross-tenant opt-out, set only inside declared cross-tenant work.
CREATE OR REPLACE FUNCTION nexus_cross_tenant() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.cross_tenant', true), 'off') IN ('on', 'true', '1')
$$;

-- Keep the legacy name working (older policies reference it), but make it read
-- the setting the application actually sets.
CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT nexus_current_tenant()
$$;

DO $$
DECLARE
  target record;
  force_rls boolean := coalesce(current_setting('nexus.force_rls', true), 'off') IN ('on', 'true', '1');
  covered int := 0;
  forced int := 0;
BEGIN
  FOR target IN
    SELECT c.oid::regclass AS relation
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r'
      AND n.nspname = current_schema()
      AND c.relname <> '_prisma_migrations'
      AND EXISTS (
        SELECT 1 FROM information_schema.columns col
        WHERE col.table_schema = n.nspname
          AND col.table_name = c.relname
          AND col.column_name = 'tenantId'
      )
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target.relation);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', target.relation);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s '
      'USING (nexus_cross_tenant() OR "tenantId" = nexus_current_tenant()) '
      'WITH CHECK (nexus_cross_tenant() OR "tenantId" = nexus_current_tenant())',
      target.relation
    );
    covered := covered + 1;

    IF force_rls THEN
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target.relation);
      forced := forced + 1;
    END IF;
  END LOOP;

  RAISE NOTICE 'tenant isolation: % tables have a policy, % are forced (nexus.force_rls=%)',
    covered, forced, coalesce(current_setting('nexus.force_rls', true), 'off');
END $$;
