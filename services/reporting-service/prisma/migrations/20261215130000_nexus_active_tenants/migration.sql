-- nexus_active_tenants(): the tenant ids that have at least one reporting artifact.
--
-- Why this exists. The nightly pipeline-snapshot job has to decide which tenants
-- to snapshot, which is a cross-tenant question: it runs on a timer with no tenant
-- bound, and every table here carries a tenant_isolation policy reading
-- nexus_current_tenant(), which returns NULL outside a bound request. The job used
-- to answer the question with six `findMany({ distinct: ['tenantId'] })` scans on
-- the application client. Under RLS those return 0 rows and raise nothing, so the
-- tenant set was empty, the loop took no snapshot for any tenant, and the
-- scheduler's `catch {}` swallowed the result. The job reported healthy while
-- doing nothing, which is the failure this function removes.
--
-- This is the one deliberate cross-tenant read in that path, and it returns tenant
-- ids and nothing else: no row ids, no row data, no parameters, no dynamic SQL. It
-- is a UNION over the reporting artifacts rather than a single table, because the
-- job's own definition of a live tenant is "has any reporting artifact", and
-- narrowing that would silently drop tenants that only have, say, a dashboard.
--
-- Privilege boundary, and why the grant is written this way:
--   * SECURITY DEFINER with an explicitly pinned search_path. Without one, a
--     SECURITY DEFINER function is a privilege-escalation primitive.
--   * EXECUTE is revoked from PUBLIC. A new function is executable by PUBLIC by
--     default, which would hand every role in the database the cross-tenant read.
--   * The caller is the sweeper role, because the enumeration is the cross-tenant
--     read in that path; the application role is granted too so a future caller on
--     the pin client does not have to rediscover this.
--   * The grant then has to reach those roles, which may not exist yet:
--     scripts/db/apply-rls.sh creates nexus_app in 20261210120200_app_role.sql, and
--     a fresh database runs migrations before that. So the loop grants to the two
--     known app-role names if they exist, and to whatever role already holds SELECT
--     on "SavedReport" - which is what the deploy role has by the time it queries.
--     Nothing here grants to PUBLIC, and '%I' on a non-existent role would fail,
--     which is why PUBLIC is excluded by name rather than quoted.
--
-- Idempotent: CREATE OR REPLACE, and the grant loop skips roles that do not exist.

CREATE OR REPLACE FUNCTION public.nexus_active_tenants()
RETURNS TABLE (tenant_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT t AS tenant_id FROM (
    SELECT "tenantId"::text AS t FROM public."SavedReport"
    UNION SELECT "tenantId"::text FROM public."ReportDefinition"
    UNION SELECT "tenantId"::text FROM public."ReportSchedule"
    UNION SELECT "tenantId"::text FROM public."Dashboard"
    UNION SELECT "tenantId"::text FROM public."BiSavedReport"
    UNION SELECT "tenantId"::text FROM public."PipelineSnapshot"
  ) AS artifacts
  WHERE t IS NOT NULL;
$$;

REVOKE ALL ON FUNCTION public.nexus_active_tenants() FROM PUBLIC;

DO $$
DECLARE
  app_role text;
BEGIN
  FOR app_role IN
    SELECT rolname FROM pg_roles WHERE rolname IN ('nexus_app', 'nexus', 'nexus_sweeper')
    UNION
    SELECT grantee FROM information_schema.role_table_grants
     WHERE table_schema = 'public'
       AND table_name = 'SavedReport'
       AND privilege_type = 'SELECT'
       AND grantee <> 'PUBLIC'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.nexus_active_tenants() TO %I', app_role);
  END LOOP;
END
$$;
