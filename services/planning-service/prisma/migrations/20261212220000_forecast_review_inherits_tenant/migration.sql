-- ============================================================================
-- ForecastReview inherits its tenant from its submission
-- ============================================================================
--
-- WHY: "ForecastReview" carries no tenantId column - it hangs off
-- "ForecastSubmission" through submissionId. The catalog-derived loop in
-- 20261210120000_tenant_isolation_rls.sql makes a policy for every table that
-- HAS a tenantId column, so this one was not skipped politely: nothing was done
-- to it, and row level security was never enabled. As the non-owner application
-- role with tenant-a bound, a tenant-b review row was readable.
--
-- The planning schema skipped this model in the Prisma extension's skipModels
-- for the same reason (no tenantId to inject), so the extension was the only
-- thing standing between a GraphQL resolver and another tenant's review notes.
-- That extension is gone in this change.
--
-- HOW: the tenant is derived through the parent rather than copied onto the
-- child. A child row is visible when a parent row with the same id is visible,
-- and the parent's own policy decides that. This grants nothing the parent
-- policy did not already grant.
--
-- FOR ALL, not just SELECT: RLS with only a SELECT policy would deny every
-- INSERT, UPDATE and DELETE to the application role, so recording a review would
-- start failing. WITH CHECK carries the same condition, so a row cannot be
-- written into another tenant's submission either.
--
-- FAIL CLOSED: with no tenant bound the parent's policy admits nothing, the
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
   WHERE relname = 'ForecastReview' AND relnamespace = 'public'::regnamespace;
  IF child_has_rls IS NULL THEN
    RAISE EXCEPTION 'ForecastReview does not exist; the datamodel and this migration disagree';
  END IF;

  EXECUTE 'ALTER TABLE "ForecastReview" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS tenant_isolation_via_parent ON "ForecastReview"';
  EXECUTE 'CREATE POLICY tenant_isolation_via_parent ON "ForecastReview" FOR ALL '
       || 'USING (EXISTS (SELECT 1 FROM "ForecastSubmission" p WHERE p.id = "ForecastReview"."submissionId")) '
       || 'WITH CHECK (EXISTS (SELECT 1 FROM "ForecastSubmission" p WHERE p.id = "ForecastReview"."submissionId"))';
  RAISE NOTICE 'ForecastReview inherits its tenant through ForecastSubmission(submissionId)';
END $$;
