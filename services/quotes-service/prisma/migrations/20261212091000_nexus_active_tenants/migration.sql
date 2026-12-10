-- nexus_active_tenants(): the tenant ids that have at least one Quote row.
--
-- Why this exists. The quote-expiry poller is a timer: it runs with no request
-- context, so the tenant AsyncLocalStorage is empty and the tenant Prisma
-- extension fails closed (TenantContextError) before any SQL is sent. Its
-- previous scan had no tenant bound at all, so on any database where the
-- extension is enforced the tick threw and the catch logged a warning, and no
-- quote has ever expired. Binding a tenant per iteration needs a way to learn
-- which tenants exist, and every tenant-scoped table is invisible without one.
--
-- This function is the one deliberate cross-tenant read in that path, and it
-- returns tenant ids and nothing else: no row ids, no row data, no parameters,
-- no dynamic SQL. The candidate predicate stays in TypeScript where it is
-- reviewable, and the caller loops per tenant with the tenant bound.
--
-- Sourced from "Quote" itself, so it is complete by construction for this
-- poller: a tenant with an expirable quote necessarily has a row here. Note that
-- MutualActionItem."tenantId" is nullable in this schema and OutboxMessage is a
-- global table, so neither is a correct source; a tenant whose only rows are
-- those is out of scope for expiry and costs nothing.
--
-- Cost: SELECT DISTINCT "tenantId" over "Quote". There is no tenantId-only
-- index, but every composite index on this table leads with tenantId
-- (@@unique([tenantId, quoteNumber]), @@index([tenantId, dealId])), so the plan
-- is an index-only scan rather than a heap scan. It still grows with the table,
-- which is the part that matters: the caller's per-tick cap bounds the caller's
-- work, not this scan. If it ever bites, the order is a small tenants table
-- maintained at tenant creation and read instead of this DISTINCT, then keyset
-- paging on tenantId so a tick resumes instead of restarting.
--
-- Privilege boundary: SECURITY DEFINER with an explicitly pinned search_path
-- (without one, a SECURITY DEFINER function is a privilege-escalation
-- primitive); EXECUTE revoked from PUBLIC, because a new function is executable
-- by PUBLIC by default and that would hand every role in the database the
-- cross-tenant read. The grant then has to reach the application role, which may
-- not exist when migrations run on a fresh database - scripts/db/apply-rls.sh
-- creates nexus_app in 20261210120200_app_role.sql, after this. So the loop
-- grants to the two known app-role names if they exist, and to whatever role
-- already holds SELECT on "Quote". '%I' on a non-existent role would fail, which
-- is why PUBLIC is excluded by name rather than quoted. The test harness makes
-- the same grant after it creates the role, which is the only way the grant path
-- is exercised rather than assumed.

CREATE OR REPLACE FUNCTION public.nexus_active_tenants()
RETURNS TABLE (tenant_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT q."tenantId"::text AS tenant_id FROM public."Quote" AS q;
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
       AND table_name = 'Quote'
       AND privilege_type = 'SELECT'
       AND grantee <> 'PUBLIC'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.nexus_active_tenants() TO %I', app_role);
  END LOOP;
END
$$;
