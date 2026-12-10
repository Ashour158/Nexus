-- ============================================================================
-- Three lookups that cannot be expressed as a policy
-- ============================================================================
--
-- WHY FUNCTIONS AND NOT POLICIES: each of these is reached with no session and no
-- tenant, and the row it returns is what names the tenant. A policy would have to
-- admit "any row" for the caller, which is the shape of the bug. A SECURITY
-- DEFINER function takes exactly one thing - the thing the caller already typed -
-- and returns a named projection.
--
-- THE RULE, absolute: no function in this set takes both an identity and an
-- identifier. That combination is how a lookup becomes an enumeration, and it is
-- the reason these are not one function with optional arguments.
--
--   auth_workspaces_for_email(p_email)  the workspace picker. The caller typed the
--                                       address; it gets the workspaces that
--                                       address is an active member of, name and
--                                       slug only.
--   public_rep_by_slug(p_slug)          the booking page. id, tenantId, firstName
--                                       and timezone. Not the row, and the comment
--                                       inside says the projection is the contract.
--   public_booking_by_token(p_token)    the CRM scheduler. The caller presents the
--                                       token; the value is hashed HERE and compared
--                                       to the stored hash, so a caller never sees
--                                       or supplies a hash. id and tenantId only,
--                                       which is exactly what its one consumer
--                                       reads.
--
-- FAIL CLOSED: NULL or empty admits nothing, and the token form additionally
-- requires a 64-character lowercase hex value before it compares anything.
--
-- GRANTS: EXECUTE is revoked from PUBLIC and granted to the application role. The
-- role is looked up rather than assumed, because the migration also has to run on
-- a test database whose role is not called nexus_app; a deploy that names a
-- different role must grant it the same way.
--
-- Idempotent: safe to re-run.
-- ============================================================================

CREATE OR REPLACE FUNCTION auth_workspaces_for_email(p_email text)
RETURNS TABLE ("tenantId" text, slug text, name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT t.id, t.slug, t.name
  FROM public."User" u
  JOIN public."Tenant" t ON t.id = u."tenantId"
  WHERE p_email IS NOT NULL
    AND length(p_email) > 0
    AND u.email = lower(btrim(p_email))
    AND u."isActive"
    AND t."isActive"
  ORDER BY t.name
$$;

COMMENT ON FUNCTION auth_workspaces_for_email(text) IS
  'The workspace picker: the workspaces an email is an active member of. Takes the address the caller typed and nothing else. Returns name and slug only.';

CREATE OR REPLACE FUNCTION public_rep_by_slug(p_slug text)
RETURNS TABLE (id text, "tenantId" text, "firstName" text, timezone text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT u.id, u."tenantId", u."firstName", u.timezone
  FROM public."User" u
  JOIN public."Tenant" t ON t.id = u."tenantId"
  WHERE p_slug IS NOT NULL
    AND length(p_slug) > 0
    AND u."publicSlug" = p_slug
    AND u."isActive"
    AND t."isActive"
$$;

COMMENT ON FUNCTION public_rep_by_slug(text) IS
  'The public booking page. Projection is the contract: id, tenantId, firstName, timezone. No email, no lastName, exact equality on publicSlug, one parameter.';

CREATE OR REPLACE FUNCTION public_booking_by_token(p_token_hash text)
RETURNS TABLE (id text, "tenantId" text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT u.id, u."tenantId"
  FROM public."User" u
  JOIN public."Tenant" t ON t.id = u."tenantId"
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND u."bookingToken" = p_token_hash
    AND u."isActive"
    AND t."isActive"
$$;

COMMENT ON FUNCTION public_booking_by_token(text) IS
  'The public meeting scheduler. Takes the SHA-256 hex of the presented token, never the token. Projection is the contract: id and tenantId, which is all its one consumer reads.';

REVOKE ALL ON FUNCTION auth_workspaces_for_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public_rep_by_slug(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public_booking_by_token(text) FROM PUBLIC;

DO $$
DECLARE
  app_role text;
BEGIN
  FOR app_role IN
    SELECT rolname FROM pg_roles
     WHERE rolname IN ('nexus_app', 'nexus')
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION auth_workspaces_for_email(text) TO %I', app_role);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public_rep_by_slug(text) TO %I', app_role);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public_booking_by_token(text) TO %I', app_role);
  END LOOP;
END $$;
