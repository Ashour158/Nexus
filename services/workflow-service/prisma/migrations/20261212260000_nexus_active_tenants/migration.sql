-- nexus_active_tenants(): the tenant ids that have at least one WorkflowExecution row.
--
-- Why this exists. A cross-tenant sweep has no way to discover which tenants to
-- scan. Every table in this database carries "tenantId", every one of them is
-- covered by a tenant_isolation policy reading nexus_current_tenant(), and that
-- returns NULL outside a bound request - so a scan with no tenant bound matches
-- nothing, returns 0 rows and raises nothing. The sweep then reports success
-- having done no work, which is what the SLA poller did before this migration.
--
-- This function is the one deliberate cross-tenant read in that path, and it
-- returns tenant ids and nothing else: no row ids, no row data, no parameters,
-- no dynamic SQL. The candidate predicate stays in TypeScript where it is
-- reviewable, and the caller loops per tenant with the tenant bound.
--
-- It is sourced from "WorkflowExecution" itself, so it is complete by construction: a
-- tenant with a workflow execution necessarily has a row here. A tenant whose
-- executions are all finished is returned and simply matches nothing, which
-- costs one empty pass.
--
-- Privilege boundary, and why the grant is written this way:
--   * SECURITY DEFINER with an explicitly pinned search_path. Without one, a
--     SECURITY DEFINER function is a privilege-escalation primitive.
--   * EXECUTE is revoked from PUBLIC. A new function is executable by PUBLIC by
--     default, which would hand every role in the database the cross-tenant read.
--   * The grant then has to reach the application role, which may not exist yet:
--     scripts/db/apply-rls.sh creates nexus_app in 20261210120200_app_role.sql,
--     and a fresh database runs migrations before that. So the loop grants to the
--     two known app-role names if they exist, and to whatever role already holds
--     SELECT on "WorkflowExecution" - which is what the deploy role has by the time it
--     queries. Nothing here grants to PUBLIC, and '%I' on a non-existent role
--     would fail, which is why PUBLIC is excluded by name rather than quoted.
--   * The test harness makes the same grant after it creates the role. That is
--     the only way the grant path gets exercised rather than assumed.

CREATE OR REPLACE FUNCTION public.nexus_active_tenants()
RETURNS TABLE (tenant_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT t."tenantId"::text AS tenant_id FROM public."WorkflowExecution" AS t;
$$;

REVOKE ALL ON FUNCTION public.nexus_active_tenants() FROM PUBLIC;

DO $$
DECLARE
  app_role text;
BEGIN
  FOR app_role IN
    SELECT rolname FROM pg_roles WHERE rolname IN ('nexus_app', 'nexus')
    UNION
    SELECT grantee FROM information_schema.role_table_grants
     WHERE table_schema = 'public'
       AND table_name = 'WorkflowExecution'
       AND privilege_type = 'SELECT'
       AND grantee <> 'PUBLIC'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.nexus_active_tenants() TO %I', app_role);
  END LOOP;
END
$$;
