-- ============================================================================
-- ForecastReview inherit the tenant from the parent
-- ============================================================================
--
-- WHY: ForecastReview in this schema carry no tenantId column. The catalog-derived
-- loop in infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql
-- makes a policy for every table that HAS a tenantId column, so these tables were
-- not skipped politely: nothing was done to them at all, row level security was
-- never enabled, and this service's createTenantPrismaExtension skips them by
-- configuration (skipModels). No filter, no policy, no setting.
--
-- They are not only reached by joining through a parent: each has its own query
-- path in this service (resolvers, DataLoaders, route handlers), so the extension's
-- WHERE never touches them.
--
-- HOW, and why not a tenantId column: a child row belongs to a parent, and copying
-- the tenant onto the child invites drift the moment a parent moves or a backfill
-- half-completes. The policy derives the tenant through the parent: the row is
-- visible when a parent row with the same id is visible, and the parent's own
-- policy decides that (tenant match, or nexus_cross_tenant() for a declared
-- cross-tenant session). This grants nothing the parent policy did not already
-- grant.
--
-- FOR ALL, not just SELECT: enabling RLS with only a SELECT policy would deny every
-- INSERT, UPDATE and DELETE on these tables to the application role. WITH CHECK
-- carries the same condition, so a row cannot be written into another tenant's
-- parent either.
--
-- FAIL CLOSED: with no tenant bound, the parent's policy admits nothing, the EXISTS
-- is false, and the child admits nothing.
--
-- Idempotent: safe to re-run.
-- ============================================================================

-- ForecastReview: derives its tenant through ForecastSubmission
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'ForecastReview' AND relnamespace = 'public'::regnamespace) THEN
    RAISE EXCEPTION 'ForecastReview does not exist; the datamodel and this migration disagree';
  END IF;
END $$;

ALTER TABLE "ForecastReview" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ForecastReview" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "ForecastReview";
CREATE POLICY tenant_isolation ON "ForecastReview"
  FOR ALL
  USING (EXISTS (SELECT 1 FROM "ForecastSubmission" p WHERE p.id = "ForecastReview"."submissionId" AND p."tenantId" = nullif(current_setting('app.current_tenant_id', true), '')))
  WITH CHECK (EXISTS (SELECT 1 FROM "ForecastSubmission" p WHERE p.id = "ForecastReview"."submissionId" AND p."tenantId" = nullif(current_setting('app.current_tenant_id', true), '')));
