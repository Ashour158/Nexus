-- ============================================================================
-- TerritoryRule inherits its tenant from its parent Territory
-- ============================================================================
--
-- WHY: TerritoryRule is the one table in this schema with no tenantId column.
-- The catalog-derived loop in 20261210120000_tenant_isolation_rls.sql makes a
-- policy for every table that HAS a tenantId column, so this table was not
-- skipped politely: nothing was done to it, and row level security was never
-- enabled on it. It was also the single entry in this service's
-- `skipModels: ['TerritoryRule']`, which meant the Prisma extension never
-- constrained it either.
--
-- HOW, and why not a tenantId column: a rule row belongs to a territory, and
-- copying the tenant onto the child invites drift the moment a parent moves or
-- a backfill half-completes. So the policy derives the tenant through the
-- parent: the row is visible when a parent Territory row with the same id is
-- visible, and Territory's own policy decides that (tenant match, or
-- nexus_cross_tenant() for a declared cross-tenant session). This grants
-- nothing the parent policy did not already grant.
--
-- FOR ALL, not just SELECT: enabling RLS with only a SELECT policy would deny
-- every INSERT, UPDATE and DELETE on this table to the application role, so
-- creating a territory with rules would start failing. WITH CHECK carries the
-- same condition, so a rule cannot be written into another tenant's territory.
--
-- FAIL CLOSED: with no tenant bound, the parent's policy admits nothing, the
-- EXISTS is false, and the child admits nothing.
--
-- Idempotent: safe to re-run.
-- ============================================================================

DO $$
DECLARE
  child_has_rls boolean;
BEGIN
  SELECT relrowsecurity INTO child_has_rls
    FROM pg_class
   WHERE relname = 'TerritoryRule' AND relnamespace = 'public'::regnamespace;
  IF child_has_rls IS NULL THEN
    RAISE EXCEPTION 'TerritoryRule does not exist; the datamodel and this migration disagree';
  END IF;

  IF NOT child_has_rls THEN
    ALTER TABLE "TerritoryRule" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "TerritoryRule" FORCE ROW LEVEL SECURITY;
  END IF;

  DROP POLICY IF EXISTS tenant_isolation ON "TerritoryRule";
  CREATE POLICY tenant_isolation ON "TerritoryRule"
    FOR ALL
    USING (
      EXISTS (
        SELECT 1 FROM "Territory" t
         WHERE t.id = "TerritoryRule"."territoryId"
           AND t."tenantId" = nullif(current_setting('app.current_tenant_id', true), '')
      )
    )
    WITH CHECK (
      EXISTS (
        SELECT 1 FROM "Territory" t
         WHERE t.id = "TerritoryRule"."territoryId"
           AND t."tenantId" = nullif(current_setting('app.current_tenant_id', true), '')
      )
    );
END $$;
