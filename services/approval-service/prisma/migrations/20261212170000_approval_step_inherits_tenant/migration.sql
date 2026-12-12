-- ============================================================================
-- ApprovalStep: the application role can read the steps of its own requests
-- ============================================================================
--
-- WHY: ApprovalStep carries no tenantId column - it belongs to an ApprovalRequest
-- through requestId - so the catalog-derived loop in
-- 20261210120000_tenant_isolation_rls.sql never made a policy for it. Then
-- 20261212000000_sweeper_role.sql did two things to it: granted SELECT to
-- nexus_sweeper, and ENABLE ROW LEVEL SECURITY on every table in its list. With RLS
-- on and the only policy bound to nexus_sweeper, the application role sees nothing:
-- measured on a database built from main, tenant-a bound,
--
--   select * from "ApprovalStep"  ->  (none)     with two steps present
--
-- and approval-service queries that table on its main paths
-- (graphql/resolvers.ts:71, :99, :102, :119, and eight call sites in
-- services/requests.service.ts). On a policies-enforced database the approval flow's
-- steps read empty and every create or update on them is refused.
--
-- HOW: the same derived shape as the child tables in crm, cadence, document and
-- planning. A step is visible when its parent request is visible, and the parent's own
-- policy decides that (tenant match, or nexus_cross_tenant() for a declared
-- cross-tenant session). FOR ALL with the same condition as WITH CHECK, so a step
-- cannot be written into another tenant's request either. Fails closed: with no tenant
-- bound the parent admits nothing, so the step admits nothing.
--
-- The sweeper's own policy on this table is untouched; permissive policies OR
-- together, so nexus_sweeper keeps its access and the application gets its own.
--
-- Idempotent: safe to re-run.
-- ============================================================================

DO $$
DECLARE
  has_rls boolean;
BEGIN
  SELECT relrowsecurity INTO has_rls
    FROM pg_class
   WHERE relname = 'ApprovalStep' AND relnamespace = 'public'::regnamespace;
  IF has_rls IS NULL THEN
    RAISE EXCEPTION 'ApprovalStep does not exist; the datamodel and this migration disagree';
  END IF;

  IF NOT has_rls THEN
    ALTER TABLE "ApprovalStep" ENABLE ROW LEVEL SECURITY;
  END IF;

  DROP POLICY IF EXISTS tenant_isolation_via_request ON "ApprovalStep";
  CREATE POLICY tenant_isolation_via_request ON "ApprovalStep"
    FOR ALL
    TO nexus_app
    USING (
      EXISTS (
        SELECT 1 FROM "ApprovalRequest" p
         WHERE p.id = "ApprovalStep"."requestId"
           AND (nexus_cross_tenant() OR p."tenantId" = nexus_current_tenant())
      )
    )
    WITH CHECK (
      EXISTS (
        SELECT 1 FROM "ApprovalRequest" p
         WHERE p.id = "ApprovalStep"."requestId"
           AND (nexus_cross_tenant() OR p."tenantId" = nexus_current_tenant())
      )
    );
END $$;
