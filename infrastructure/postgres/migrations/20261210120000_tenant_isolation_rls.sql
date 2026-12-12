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

-- The session functions themselves live in 20261210110000_tenant_functions.sql,
-- which has no table dependency and therefore runs before any service migration that
-- writes a policy. They are asserted here, not created here: this migration refuses to
-- run on an empty schema, so it can never be the thing that provides them.
DO $$
BEGIN
  IF to_regprocedure('public.nexus_current_tenant()') IS NULL
     OR to_regprocedure('public.nexus_cross_tenant()') IS NULL THEN
    RAISE EXCEPTION 'nexus_current_tenant()/nexus_cross_tenant() are missing; apply 20261210110000_tenant_functions.sql first';
  END IF;
END $$;


DO $$
DECLARE
  target record;
  force_rls boolean := coalesce(current_setting('nexus.force_rls', true), 'off') IN ('on', 'true', '1');
  covered int := 0;
  forced int := 0;
  base_tables int := 0;
BEGIN
  -- A schema that is not there yet is not a database with nothing to protect.
  --
  -- Found by executing this migration on a fresh database before its service's
  -- schema had been applied: the loop below matched no table, the migration
  -- printed "tenant isolation: 0 tables have a policy" and exited zero, and the
  -- database ended up with no policies at all while every check reported
  -- success. A deploy that applies posture before migrations on a fresh host
  -- would have produced exactly that: a silent isolation gap that reads as a
  -- green step in the log.
  --
  -- scripts/prod/deploy.sh already migrates before it applies the posture, so
  -- the ordering there is right. This guard is what makes a manual apply, a
  -- re-run against a database whose migrations failed, or a future caller that
  -- gets the order wrong fail loudly instead of quietly doing nothing.
  SELECT count(*) INTO base_tables
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind = 'r'
     AND n.nspname = current_schema()
     AND c.relname <> '_prisma_migrations';

  IF base_tables = 0 THEN
    RAISE EXCEPTION
      'tenant isolation: schema % has no tables, so this migration would create no policy. Apply the service''s migrations before the posture; refusing rather than reporting success for nothing.',
      current_schema();
  END IF;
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
    -- TO nexus_app, not the default TO PUBLIC. A policy with no TO clause is granted
    -- to every role, including nexus_sweeper, which is a wider grant than anyone wrote
    -- on purpose: the sweeper is supposed to reach these tables through its own
    -- role-bound policy, and 20261212000000_sweeper_role.sql refuses to run at all
    -- while a PUBLIC policy sits on one of its declared tables. It failed on
    -- ApprovalRequest for exactly that reason. Naming the application role is what the
    -- check is asking for, and it is the narrower grant.
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s TO nexus_app '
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

  IF covered = 0 THEN
    RAISE NOTICE 'tenant isolation: 0 of % table(s) in % carry a tenantId column, so no policy was created. If this database is expected to hold tenant data, the schema is not the one this posture was written for.',
      base_tables, current_schema();
  ELSE
    RAISE NOTICE 'tenant isolation: % tables have a policy, % are forced (nexus.force_rls=%)',
      covered, forced, coalesce(current_setting('nexus.force_rls', true), 'off');
  END IF;
END $$;
