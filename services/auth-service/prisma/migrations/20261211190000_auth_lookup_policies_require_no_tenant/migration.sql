-- ============================================================================
-- The lookup policies apply only when no tenant is bound
-- ============================================================================
--
-- THE HOLE. Every policy on "User" and "Invitation" is PERMISSIVE (there is no
-- AS RESTRICTIVE policy anywhere in this repository), and permissive policies on
-- one table are ORed. So under the policies posture the effective predicate on
-- "User" was:
--
--   "tenantId" = nexus_current_tenant()
--     OR email = current_setting('app.auth_email')
--     OR id    = current_setting('app.auth_user_id')
--
-- A transaction that bound a tenant AND set app.auth_email could therefore read
-- a User row belonging to a different tenant. Measured on a scratch cluster
-- before this migration: with tenant-a bound and app.auth_email = bob@b.test,
-- a SELECT on "User" returned u-a (its own tenant) AND u-b (tenant-b's row).
-- After this migration the same transaction returns u-a only.
--
-- WHY NOTHING BROKE YET: auth's tables have RLS switched off in the deployed
-- snapshot, so the OR was never evaluated, and no call site binds a tenant and
-- sets a lookup setting in the same transaction. Both of those are properties of
-- today's call sites and today's posture, not of the database.
--
-- THE FIX, and why it is this one. Each lookup policy now applies only when no
-- tenant is bound. That states the intent where the policy is: the lookup
-- policies exist for the paths that run BEFORE a tenant is known (login, the
-- workspace picker, password reset, invite preview), and those paths bind no
-- tenant. When a tenant IS bound the tenant policy alone decides, with no OR.
--
-- nexus_current_tenant() is NULLIF(current_setting('app.current_tenant_id',
-- true), ''): current_setting is called with missing_ok = true, so an unset
-- setting returns NULL rather than raising, and the empty string is NULLed too.
-- Verified on a scratch cluster: with the setting never set, the function
-- returns NULL and no error. That is what makes this a narrowing rather than an
-- outage on the login path.
--
-- WHY NOT make tenant_isolation RESTRICTIVE instead: that would AND it against
-- every other policy on the table, including the outbox relay's role-bound
-- policy and the pin policies in other databases. The blast radius of that is
-- not measured, and the lookup policies are the only ones that need the guard.
--
-- WHAT EACH POLICY STILL DOES, unchanged except for the guard:
--   auth_email_lookup_select   login, workspace picker, password reset: the row
--                              whose email the caller typed. SELECT only.
--   auth_user_id_lookup_select MFA challenge and reset, where a verified
--                              credential named the user id. SELECT only.
--   invite_token_lookup_select invite preview: the invitation whose hash the
--                              caller presented.
--   invite_token_lookup_update invite acceptance: same key, UPDATE. Kept FOR
--                              UPDATE with the guard on both USING and WITH
--                              CHECK (WITH CHECK defaults to USING), because the
--                              accept path either binds no tenant, in which case
--                              this policy applies, or binds the invitation's
--                              own tenant, in which case tenant_isolation admits
--                              the row and this policy does not apply at all.
--
-- The guard inlines NULLIF(current_setting('app.current_tenant_id', true), '')
-- rather than calling nexus_current_tenant(), because that helper comes from
-- infrastructure/postgres/migrations (apply-rls), which deploy.sh runs after the
-- prisma migrations: a prisma migration that calls it fails 42883 on a clean
-- database. 20261211150000 and 20261211160000 inline it for the same reason.
--
-- Idempotent: DROP IF EXISTS then CREATE, safe to re-run.
-- ============================================================================

DROP POLICY IF EXISTS auth_email_lookup_select ON "User";
CREATE POLICY auth_email_lookup_select ON "User"
  FOR SELECT
  USING (email = NULLIF(current_setting('app.auth_email', true), '')
         AND NULLIF(current_setting('app.current_tenant_id', true), '') IS NULL);

DROP POLICY IF EXISTS auth_user_id_lookup_select ON "User";
CREATE POLICY auth_user_id_lookup_select ON "User"
  FOR SELECT
  USING (id = NULLIF(current_setting('app.auth_user_id', true), '')
         AND NULLIF(current_setting('app.current_tenant_id', true), '') IS NULL);

DROP POLICY IF EXISTS invite_token_lookup_select ON "Invitation";
CREATE POLICY invite_token_lookup_select ON "Invitation"
  FOR SELECT
  USING ("tokenHash" = NULLIF(current_setting('app.invite_token', true), '')
         AND NULLIF(current_setting('app.current_tenant_id', true), '') IS NULL);

DROP POLICY IF EXISTS invite_token_lookup_update ON "Invitation";
CREATE POLICY invite_token_lookup_update ON "Invitation"
  FOR UPDATE
  USING ("tokenHash" = NULLIF(current_setting('app.invite_token', true), '')
         AND NULLIF(current_setting('app.current_tenant_id', true), '') IS NULL)
  WITH CHECK ("tokenHash" = NULLIF(current_setting('app.invite_token', true), '')
         AND NULLIF(current_setting('app.current_tenant_id', true), '') IS NULL);
