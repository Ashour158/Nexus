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
-- NOT IN THIS FILE, NAMED: UserRole. It is the fifth table of the pass and it
-- follows with the rest of it; until then it is on the catalog guard's named
-- exemption list with that reason.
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
