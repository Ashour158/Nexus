-- ============================================================================
-- The auth tables the catalog loop cannot reach, and the settings that admit them
-- ============================================================================
--
-- WHY THESE TABLES HAD NO POLICY: 20261210120000 derives its table list from the
-- catalog, and its only test is "has a column named tenantId". Tenant has no such
-- column (it IS the tenant), and Session, PasswordReset, MfaConfiguration and
-- UserRole are child tables that name a person, not a tenant. So the loop skipped
-- them and they had no policy at all while the rest of the schema had one.
--
-- WHAT ADMITS EACH TABLE. Two settings can name a person, and the difference is
-- where the value comes from, never what it means:
--
--   app.current_user_id  set by the request scope (createTenantScopedClient) from
--                        the verified JWT. Authenticated paths get it for free
--                        and never set it by hand.
--   app.auth_user_id     bound explicitly by withAuthUserId, on a path that has
--                        no session and has just verified a credential that names
--                        the person (an MFA challenge token, a password-reset row).
--
-- Both are transaction-local. Every arm below is a predicate on the row's own
-- column, so a setting can only ever admit the rows it names.
--
-- Tenant also gets a slug arm, SELECT only, exact equality, because the read that
-- tells login which workspace an email belongs to cannot itself require a tenant.
-- The login path clears app.workspace_slug on the same connection before the
-- request ends.
--
-- FAIL CLOSED: current_setting(..., true) is NULL when unset and NULLIF turns an
-- empty string into NULL, so unset, empty and non-matching all admit nothing.
--
-- USERROLE IS IN THIS FILE, and it is the one table of the pass that needed a
-- shape of its own. It has no tenantId column, like the four above, but unlike
-- them its row names a user and a role rather than a person the row is about:
-- the tenant lives on the parent User row. So its tenant arm is an EXISTS
-- through "User" instead of an equality on its own column, and its login arm is
-- keyed on userId with the same "no tenant bound" guard the lookup narrowing
-- adds to User and Invitation.
--
-- It is folded into this file rather than following it in its own migration
-- because this file has not run on the host yet. Two migrations that have never
-- run, one deploy apart, against real data, is a worse risk than one that has
-- never run; and until one of them runs, UserRole has no policy and no RLS, so
-- it is the only auth table that is unprotected at every posture, not just at
-- the ones where the other four are.
--
-- Idempotent: safe to re-run.
-- ============================================================================

-- ---------------------------------------------------------------- Tenant
ALTER TABLE "Tenant" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_self ON "Tenant";
CREATE POLICY tenant_self ON "Tenant"
  FOR ALL
  USING (id = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK (id = NULLIF(current_setting('app.current_tenant_id', true), ''));

DROP POLICY IF EXISTS tenant_slug_lookup_select ON "Tenant";
CREATE POLICY tenant_slug_lookup_select ON "Tenant"
  FOR SELECT
  USING (slug = NULLIF(current_setting('app.workspace_slug', true), ''));

-- --------------------------------------------------------------- Session
ALTER TABLE "Session" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS session_person ON "Session";
CREATE POLICY session_person ON "Session"
  FOR ALL
  USING ("userId" = NULLIF(current_setting('app.current_user_id', true), ''))
  WITH CHECK ("userId" = NULLIF(current_setting('app.current_user_id', true), ''));

DROP POLICY IF EXISTS session_person_challenge ON "Session";
CREATE POLICY session_person_challenge ON "Session"
  FOR ALL
  USING ("userId" = NULLIF(current_setting('app.auth_user_id', true), ''))
  WITH CHECK ("userId" = NULLIF(current_setting('app.auth_user_id', true), ''));

DROP POLICY IF EXISTS session_token_select ON "Session";
CREATE POLICY session_token_select ON "Session"
  FOR SELECT
  USING ("refreshToken" = NULLIF(current_setting('app.session_token', true), ''));

DROP POLICY IF EXISTS session_token_update ON "Session";
CREATE POLICY session_token_update ON "Session"
  FOR UPDATE
  USING ("refreshToken" = NULLIF(current_setting('app.session_token', true), ''))
  WITH CHECK ("refreshToken" = NULLIF(current_setting('app.session_token', true), ''));

DROP POLICY IF EXISTS session_token_insert ON "Session";
CREATE POLICY session_token_insert ON "Session"
  FOR INSERT
  WITH CHECK ("refreshToken" = NULLIF(current_setting('app.session_token', true), ''));

-- --------------------------------------------------------- PasswordReset
ALTER TABLE "PasswordReset" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS password_reset_person ON "PasswordReset";
CREATE POLICY password_reset_person ON "PasswordReset"
  FOR ALL
  USING ("userId" = NULLIF(current_setting('app.current_user_id', true), ''))
  WITH CHECK ("userId" = NULLIF(current_setting('app.current_user_id', true), ''));

DROP POLICY IF EXISTS password_reset_person_challenge ON "PasswordReset";
CREATE POLICY password_reset_person_challenge ON "PasswordReset"
  FOR ALL
  USING ("userId" = NULLIF(current_setting('app.auth_user_id', true), ''))
  WITH CHECK ("userId" = NULLIF(current_setting('app.auth_user_id', true), ''));

DROP POLICY IF EXISTS password_reset_token_select ON "PasswordReset";
CREATE POLICY password_reset_token_select ON "PasswordReset"
  FOR SELECT
  USING (token = NULLIF(current_setting('app.reset_token', true), ''));

DROP POLICY IF EXISTS password_reset_token_update ON "PasswordReset";
CREATE POLICY password_reset_token_update ON "PasswordReset"
  FOR UPDATE
  USING (token = NULLIF(current_setting('app.reset_token', true), ''))
  WITH CHECK (token = NULLIF(current_setting('app.reset_token', true), ''));

-- ------------------------------------------------------ MfaConfiguration
ALTER TABLE "MfaConfiguration" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mfa_person_session ON "MfaConfiguration";
CREATE POLICY mfa_person_session ON "MfaConfiguration"
  FOR ALL
  USING ("userId" = NULLIF(current_setting('app.current_user_id', true), ''))
  WITH CHECK ("userId" = NULLIF(current_setting('app.current_user_id', true), ''));

DROP POLICY IF EXISTS mfa_person_challenge ON "MfaConfiguration";
CREATE POLICY mfa_person_challenge ON "MfaConfiguration"
  FOR ALL
  USING ("userId" = NULLIF(current_setting('app.auth_user_id', true), ''))
  WITH CHECK ("userId" = NULLIF(current_setting('app.auth_user_id', true), ''));

-- ------------------------------------------------------------- UserRole
-- Scoped through its parent, because the tenant is not on this row. The EXISTS
-- is the whole isolation: a row is visible only when the user it names belongs
-- to the bound tenant, so the row set for a tenant-bound request is exactly the
-- assignments of that tenant's users, and a write for another tenant's user is
-- refused by the WITH CHECK.
--
-- No nexus_cross_tenant() arm: 20261211180000 removed that hatch and
-- apply-rls.sh fails the run if any policy still reads it.
ALTER TABLE "UserRole" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_role_tenant ON "UserRole";
CREATE POLICY user_role_tenant ON "UserRole"
  FOR ALL
  USING (EXISTS (SELECT 1 FROM "User" u WHERE u.id = "UserRole"."userId" AND u."tenantId" = nexus_current_tenant()))
  WITH CHECK (EXISTS (SELECT 1 FROM "User" u WHERE u.id = "UserRole"."userId" AND u."tenantId" = nexus_current_tenant()));

-- Login has to read a person's roles before any tenant is known, and the read
-- happens with app.auth_user_id bound and nothing else (withAuthUserId, in the
-- MFA verify and the refresh-token account read). SELECT only: every write to
-- this table happens after a tenant is known - the default role on first login
-- runs inside runInTenantScope, invitation acceptance binds the invitation's
-- tenant before it creates the user, and assignRoles runs on the request-scoped
-- client - so no path needs to write here with only a person bound, and this
-- arm does not grant it.
DROP POLICY IF EXISTS user_role_login_person ON "UserRole";
CREATE POLICY user_role_login_person ON "UserRole"
  FOR SELECT
  USING ("userId" = NULLIF(current_setting('app.auth_user_id', true), '') AND nexus_current_tenant() IS NULL);
