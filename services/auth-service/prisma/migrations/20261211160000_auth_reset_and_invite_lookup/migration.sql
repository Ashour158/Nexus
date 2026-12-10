-- ============================================================================
-- The reset link and the invitation link: one row each, named by its credential
-- ============================================================================
--
-- WHY: POST /api/v1/auth/reset-password and GET /api/v1/auth/invite/:token plus
-- POST /api/v1/auth/invite/accept are public. The person clicking has no account
-- or no session yet, and the single-use token in the link is the whole
-- credential. Under the tenant_isolation policy the User row behind a reset, and
-- the Invitation row behind a link, matched nothing: every reset failed with
-- "invalid or expired token" and every invitee was locked out, while both paths
-- looked green because they fail closed.
--
-- WHAT THIS ADMITS, AND NOTHING MORE:
--   * User rows whose id equals the transaction-local app.auth_user_id. That id
--     comes from a PasswordReset row the caller has already presented a valid,
--     unexpired, unused token for.
--   * Invitation rows whose tokenHash equals the transaction-local
--     app.invite_token. The value bound is the SHA-256 of the link token, the
--     same value the column stores, so the plaintext token never reaches the
--     database as a setting.
-- SELECT on User only: the reset flow binds the tenant from that row and then
-- does every write inside it. Invitation gets UPDATE as well because accepting an
-- invitation consumes the link in the same transaction that creates the member.
--
-- FAIL CLOSED: current_setting(..., true) is NULL when unset, and NULLIF turns an
-- empty string into NULL too, so unset, empty and non-matching all admit nothing.
--
-- WHAT WOULD BREAK IT: dropping either policy or its binding in
-- src/lib/email-scope.ts; binding the plaintext token instead of the hash (it
-- would simply never match, so it fails closed but locks every invitee out);
-- setting either value at session scope instead of transaction scope (a pooled
-- connection would carry one person's credential into the next request); or
-- widening the predicate to a LIKE, which would turn one link into a family.
--
-- KNOWN GAP, NAMED NOT HIDDEN: PasswordReset carries no tenantId, so it is not
-- covered by the catalog-derived loop and the reset row itself is readable by any
-- code path holding the client. The policy above is what keeps that from
-- escalating to the user it points at. Adding tenantId to PasswordReset, Session,
-- UserRole and MfaConfiguration is a separate decision with the owner.
--
-- Idempotent: safe to re-run.
-- ============================================================================

DROP POLICY IF EXISTS auth_user_id_lookup_select ON "User";
CREATE POLICY auth_user_id_lookup_select ON "User"
  FOR SELECT
  USING (id = NULLIF(current_setting('app.auth_user_id', true), ''));

DROP POLICY IF EXISTS invite_token_lookup_select ON "Invitation";
CREATE POLICY invite_token_lookup_select ON "Invitation"
  FOR SELECT
  USING ("tokenHash" = NULLIF(current_setting('app.invite_token', true), ''));

DROP POLICY IF EXISTS invite_token_lookup_update ON "Invitation";
CREATE POLICY invite_token_lookup_update ON "Invitation"
  FOR UPDATE
  USING ("tokenHash" = NULLIF(current_setting('app.invite_token', true), ''))
  WITH CHECK ("tokenHash" = NULLIF(current_setting('app.invite_token', true), ''));
