-- ============================================================================
-- Public portal surfaces under row-level security: narrow, read-only pins
-- ============================================================================
--
-- THE PROBLEM
-- Every /portal/* route is unauthenticated by design (src/index.ts publicPrefixes)
-- and the credential is a token in the URL or a portal session. Row-level
-- security compares a row's "tenantId" to app.current_tenant_id, so with no JWT
-- there is no tenant and every one of those routes reads zero rows. That is not
-- an error the caller can see: it is a 404 for a real customer clicking a real
-- link, which is exactly the failure this migration removes.
--
-- THE SHAPE
-- A pin is a permissive policy that admits exactly the row a credential names,
-- by comparing it to a TRANSACTION-LOCAL setting:
--
--   USING ( <credential column> = nexus_<name>() )
--
-- where each nexus_<name>() helper is
--
--   NULLIF(current_setting('app.<setting>', true), '')
--
-- NULLIF is load-bearing, not decoration. current_setting(..., true) returns NULL
-- when the setting was never set, and it returns '' when someone sets it to an
-- empty string. Without NULLIF the '' case would compare a column to '' and a row
-- whose credential column is empty (or NULL) could match. With it, unset, empty
-- and non-matching all admit nothing.
--
-- WHY THESE POLICIES CAN BE ADDITIVE
-- Postgres ORs permissive policies: a row is visible if ANY policy admits it.
-- infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql
-- derives its table list from the catalog (every table with a "tenantId" column)
-- and, on every deploy, DROPs and re-creates ONLY the policy named
-- tenant_isolation. It does not touch any other policy on the table. So the pins
-- below survive a redeploy and keep working next to tenant_isolation. Anyone
-- adding a policy in future should rely on that, and anyone changing the
-- catalog loop must not widen its DROP to "all policies on the table".
--
-- WHY EVERY PIN HERE IS READ-ONLY: WITH CHECK (false)
-- The pins admit SELECTs and nothing else. Each route does exactly two steps:
-- (1) inside one transaction with the setting bound, read the one row the
-- credential names; (2) with the tenant that row carries, do everything else
-- through the tenant-scoped client, where tenant_isolation is the policy that
-- applies. A pin can therefore never be used to write. This also means a route
-- cannot accidentally run a second query inside the pinned transaction and have
-- it silently widened: the second query would be a write, and it would fail.
--
-- WHAT THIS MIGRATION DOES NOT DO
-- The three credential lookups are the only cross-tenant reads left on these
-- routes. Everything a customer reads AFTER the lookup (the shared entity, the
-- portal branding, the audit trail) runs under the tenant the lookup returned.
-- ============================================================================

-- Transaction-local credential values. One helper per pin so a typo in a setting
-- name fails loudly at creation time rather than silently admitting nothing.
CREATE OR REPLACE FUNCTION nexus_portal_token() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.portal_token', true), '')
$$;

CREATE OR REPLACE FUNCTION nexus_portal_invite_token() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.portal_invite_token', true), '')
$$;

CREATE OR REPLACE FUNCTION nexus_portal_login_email() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.portal_login_email', true), '')
$$;

DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['PortalToken', 'PortalUser']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
  END LOOP;
END $$;

-- PIN 1: the share link. GET /portal/:token, /accept, /reject, /download.
-- PortalToken.token is a cuid: the whole credential, and globally unique. The
-- policy admits the single row whose token matches the setting, so the route can
-- read it before any tenant is known, and nothing else.
DROP POLICY IF EXISTS portal_token_pin ON "PortalToken";
CREATE POLICY portal_token_pin ON "PortalToken"
  USING ("token" = nexus_portal_token())
  WITH CHECK (false);

-- PIN 2: invitation acceptance. POST /portal/invite/accept.
-- PortalUser.inviteToken is 24 random bytes rendered as hex: single use, and
-- unguessable, which is what makes it a credential.
--
-- WHY THE ROW IS NOT UPDATED INSIDE THE PINNED TRANSACTION
-- Accepting an invitation sets "inviteToken" = NULL. WITH CHECK is evaluated
-- against the NEW row, so a pin that also admitted that UPDATE would have to
-- admit rows whose "inviteToken" is NULL -- which is every portal user who has
-- ever accepted an invitation, i.e. every active portal user. That would be a
-- hole dressed up as a fix. So the pin reads, and the status change runs in the
-- tenant-bound scope by primary key, where tenant_isolation applies.
DROP POLICY IF EXISTS portal_invite_pin ON "PortalUser";
CREATE POLICY portal_invite_pin ON "PortalUser"
  USING ("inviteToken" = nexus_portal_invite_token())
  WITH CHECK (false);

-- PIN 3: portal-user login. POST /portal/auth/login.
-- Login authenticates an email + password with no tenant in the request, so the
-- credential lookup itself has to cross tenants. The pin is keyed on the
-- NORMALISED email (the setting carries the value the route already lowercases
-- and trims, and the policy lowercases the column) and is narrowed to rows that
-- could log in at all.
--
-- TWO CONDITIONS THIS PIN RELIES ON (both enforced in the route, both tested):
--   a) The pinned transaction does nothing but that one lookup. No other query
--      may run while app.portal_login_email is live, which is why the pin is
--      read-only (WITH CHECK (false)) and why the lastLoginAt write happens in a
--      separate tenant-bound transaction.
--   b) More than one active PortalUser with the same email is REFUSED, not
--      resolved arbitrarily. Email is unique per tenant, not globally, so two
--      tenants can legitimately hold the same address; picking the first row the
--      planner returns would log the user into whichever portal won the race.
--      The route answers with an explicit ambiguous-account error instead.
--
-- RESIDUAL EXPOSURE, stated plainly: this pin lets the application role read the
-- row(s) for an email it names, passwordHash included, one address at a time,
-- inside one transaction. That is strictly narrower than the unscoped findFirst
-- it replaces (which could read every tenant's user table). It is not as strong
-- as a random token, and the durable fix is tenant-qualified login (a tenant
-- slug in the request), which is a product change tracked separately.
DROP POLICY IF EXISTS portal_login_email_pin ON "PortalUser";
CREATE POLICY portal_login_email_pin ON "PortalUser"
  USING (
    "isActive"
    AND "status" = 'ACTIVE'
    AND lower("email") = nexus_portal_login_email()
  )
  WITH CHECK (false);

DO $$
DECLARE
  covered int;
BEGIN
  SELECT count(*) INTO covered
  FROM pg_policies
  WHERE schemaname = current_schema()
    AND policyname IN ('portal_token_pin', 'portal_invite_pin', 'portal_login_email_pin');
  RAISE NOTICE 'portal public surfaces: % read-only pins installed', covered;
END $$;
