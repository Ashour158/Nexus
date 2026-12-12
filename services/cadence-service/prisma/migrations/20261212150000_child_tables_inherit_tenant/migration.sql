-- ============================================================================
-- CadenceStep, StepExecution inherit the tenant from the parent
-- ============================================================================
--
-- WHY: CadenceStep, StepExecution in this schema carry no tenantId column. The catalog-derived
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

-- CadenceStep: derives its tenant through CadenceTemplate
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'CadenceStep' AND relnamespace = 'public'::regnamespace) THEN
    RAISE EXCEPTION 'CadenceStep does not exist; the datamodel and this migration disagree';
  END IF;
END $$;

ALTER TABLE "CadenceStep" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CadenceStep" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "CadenceStep";
CREATE POLICY tenant_isolation ON "CadenceStep"
  FOR ALL
  USING (EXISTS (SELECT 1 FROM "CadenceTemplate" p WHERE p.id = "CadenceStep"."cadenceId" AND p."tenantId" = nullif(current_setting('app.current_tenant_id', true), '')))
  WITH CHECK (EXISTS (SELECT 1 FROM "CadenceTemplate" p WHERE p.id = "CadenceStep"."cadenceId" AND p."tenantId" = nullif(current_setting('app.current_tenant_id', true), '')));

-- StepExecution: derives its tenant through CadenceEnrollment
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'StepExecution' AND relnamespace = 'public'::regnamespace) THEN
    RAISE EXCEPTION 'StepExecution does not exist; the datamodel and this migration disagree';
  END IF;
END $$;

ALTER TABLE "StepExecution" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "StepExecution" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "StepExecution";
CREATE POLICY tenant_isolation ON "StepExecution"
  FOR ALL
  USING (EXISTS (SELECT 1 FROM "CadenceEnrollment" p WHERE p.id = "StepExecution"."enrollmentId" AND p."tenantId" = nullif(current_setting('app.current_tenant_id', true), '')))
  WITH CHECK (EXISTS (SELECT 1 FROM "CadenceEnrollment" p WHERE p.id = "StepExecution"."enrollmentId" AND p."tenantId" = nullif(current_setting('app.current_tenant_id', true), '')));
