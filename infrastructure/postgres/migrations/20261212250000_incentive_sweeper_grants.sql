-- ============================================================================
-- nexus_sweeper: incentive-service's leaderboard worker
-- ============================================================================
--
-- WHAT THE SWEEP IS. The leaderboard worker asks which contests are running
-- across every tenant - a question no tenant can answer. It reads the candidate
-- ids as nexus_sweeper, then recomputes each contest's leaderboard inside that
-- contest's own tenant on the application role.
--
-- THE GRANT IS SELECT ON "Contest" AND NOTHING ELSE. The recompute writes
-- "ContestEntry" rows and must happen inside the tenant's scope, where a crossed
-- write is a policy violation rather than a silent success.
--
-- THE POLICY is what lets the role see rows at all: RLS is on for "Contest" and a
-- policy that matches no setting admits nothing. Bound TO nexus_sweeper only, and
-- permissive, so it ORs with tenant_isolation rather than replacing it.
--
-- Idempotent: safe to re-run. Skips the table if it is absent.
-- ============================================================================

DO $$
DECLARE
  policy_name text := 'nexus_sweeper_contest';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_sweeper') THEN
    RAISE EXCEPTION 'nexus_sweeper does not exist; apply 20261212000000_sweeper_role.sql first';
  END IF;

  IF to_regclass('public."Contest"') IS NULL THEN
    RAISE NOTICE 'incentive sweeper: "Contest" is not present in this database; nothing to grant';
    RETURN;
  END IF;

  EXECUTE 'GRANT SELECT ON public."Contest" TO nexus_sweeper';

  IF EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'Contest' AND policyname = policy_name
  ) THEN
    EXECUTE format('ALTER POLICY %I ON public."Contest" TO nexus_sweeper USING (true) WITH CHECK (true)', policy_name);
  ELSE
    EXECUTE format('CREATE POLICY %I ON public."Contest" FOR ALL TO nexus_sweeper USING (true) WITH CHECK (true)', policy_name);
  END IF;

  IF NOT has_table_privilege('nexus_sweeper', 'public."Contest"', 'SELECT') THEN
    RAISE EXCEPTION 'nexus_sweeper cannot SELECT from "Contest"; the grant did not take';
  END IF;
  IF has_table_privilege('nexus_sweeper', 'public."Contest"', 'INSERT')
     OR has_table_privilege('nexus_sweeper', 'public."Contest"', 'UPDATE')
     OR has_table_privilege('nexus_sweeper', 'public."Contest"', 'DELETE') THEN
    RAISE EXCEPTION 'nexus_sweeper holds a write privilege on "Contest"; the sweep recomputes inside the tenant';
  END IF;

  RAISE NOTICE 'incentive sweeper: "Contest" granted SELECT with a role-bound policy';
END $$;
