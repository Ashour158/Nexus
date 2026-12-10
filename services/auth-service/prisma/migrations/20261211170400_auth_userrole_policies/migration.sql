-- ============================================================================
-- UserRole: the auth table that had no policy at every posture
-- ============================================================================
--
-- WHY THIS IS ITS OWN MIGRATION, AND WHY IT CALLS NO FUNCTION. The first cut of
-- this change added these policies to 20261211170000 and it failed on a clean
-- database with 42883, "function nexus_current_tenant() does not exist". The
-- helper is not created by any prisma migration: it comes from
-- infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql,
-- which apply-rls.sh runs, and scripts/prod/deploy.sh runs the prisma migrations
-- (line 262) before apply-rls (line 389). A prisma migration that calls the
-- helper therefore depends on a database that has already had apply-rls run
-- against it, and a fresh one has not. It was green locally only because the test
-- defined the helper itself before building the policies: the suite proved the
-- policy logic and said nothing about whether the migration applies in its chain.
--
-- Two consequences, both taken here. These policies inline
-- NULLIF(current_setting('app.current_tenant_id', true), ''), which is what
-- 20261211170000 already does for its four tables, so this migration depends on
-- nothing the chain does not create and cannot drift from a second definition of
-- the helper. And 20261211170000 is untouched, so no database that has already
-- applied it sees a changed checksum.
--
-- WHY USERROLE NEEDED A MIGRATION AT ALL. It has no tenantId column, so the
-- catalog loop in 20261210120000 skips it, and 20261211170000 covers only Tenant,
-- Session, PasswordReset and MfaConfiguration. It was the one auth table with no
-- RLS and no policy in any migration: unprotected at every posture, not only at
-- the postures where the other four are.
--
-- WHAT IT HOLDS. User-to-role assignments. A query on it that does not join User
-- returns every tenant's assignments, and until now nothing in the database
-- stopped that.
--
-- THE SHAPE. The four tables in 20261211170000 carry the person on the row, so
-- their predicate is an equality on the row's own column. UserRole names a user
-- and a role and the tenant lives on the parent, so the tenant arm is an EXISTS
-- through "User". A subquery inside a policy is evaluated as the table owner, so
-- it does not depend on the parent row being visible to the caller; that was
-- measured by dropping User's own tenant policy and reading the child row anyway.
--
--   user_role_tenant        FOR ALL     the row's user belongs to the bound tenant
--   user_role_login_person  FOR SELECT  the row's user is app.auth_user_id and no
--                                       tenant is bound, so login can read a
--                                       person's roles before a tenant is known
--
-- The login arm grants reads only. Every write to this table happens after a
-- tenant is known: the default role on first login runs inside runInTenantScope,
-- invitation acceptance binds the invitation's tenant before creating the user,
-- and assignRoles runs on the request-scoped client.
--
-- No nexus_cross_tenant() arm: 20261211180000 removed that hatch and apply-rls.sh
-- fails the run if any policy still reads it.
--
-- Idempotent: safe to re-run.
-- ============================================================================

ALTER TABLE "UserRole" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_role_tenant ON "UserRole";
CREATE POLICY user_role_tenant ON "UserRole"
  FOR ALL
  USING (EXISTS (SELECT 1 FROM "User" u WHERE u.id = "UserRole"."userId" AND u."tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')))
  WITH CHECK (EXISTS (SELECT 1 FROM "User" u WHERE u.id = "UserRole"."userId" AND u."tenantId" = NULLIF(current_setting('app.current_tenant_id', true), '')));

DROP POLICY IF EXISTS user_role_login_person ON "UserRole";
CREATE POLICY user_role_login_person ON "UserRole"
  FOR SELECT
  USING ("userId" = NULLIF(current_setting('app.auth_user_id', true), '') AND NULLIF(current_setting('app.current_tenant_id', true), '') IS NULL);
