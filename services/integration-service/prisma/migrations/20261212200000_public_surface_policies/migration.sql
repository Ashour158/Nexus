-- ============================================================================
-- Integration's public surface: a read-only pin for the API token lookup
-- ============================================================================
--
-- /api/v1/public/* is reached with `Authorization: Bearer nx_live_...` and no JWT, so
-- there is no tenant in the request and no app.current_tenant_id for the policies to
-- match. The lookup that turns the token into a tenant
-- (api-tokens/store.ts, createPrismaApiTokenStore) therefore cannot use a scoped read:
-- it returns zero rows, the guard answers 401, and every API-token request fails.
--
-- The pin admits exactly the row whose tokenHash equals the transaction-local setting
-- the store binds before the read. The row carries the tenant; the guard seeds the
-- request scope with it, and every later query runs on the application role under
-- tenant_isolation.
--
-- READ-ONLY: WITH CHECK (false). The store also stamps lastUsedAt, which is a write, and
-- that write runs after the tenant is known - in the request scope, not inside the pin.
--
-- current_setting(..., true) so a request that never bound a pin sees NULL, and NULL
-- matches no row.
--
-- Idempotent: safe to re-run.
-- ============================================================================

CREATE OR REPLACE FUNCTION nexus_integration_api_token_hash() RETURNS text
  LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.integration_api_token_hash', true), '')
$$;

DO $$
BEGIN
  IF to_regclass('public."ApiToken"') IS NULL THEN
    RAISE EXCEPTION 'ApiToken does not exist; the datamodel and this migration disagree';
  END IF;

  EXECUTE 'ALTER TABLE "ApiToken" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS integration_api_token_pin ON "ApiToken"';
  EXECUTE 'CREATE POLICY integration_api_token_pin ON "ApiToken" '
          'TO nexus_app USING ("tokenHash" = nexus_integration_api_token_hash()) '
          'WITH CHECK (false)';
END $$;
