-- ============================================================================
-- The public CSAT link: one row, named by its token
-- ============================================================================
--
-- WHY: POST /api/v1/csat/respond/:token is the only unauthenticated route in
-- this service. The customer clicking a link in an email has no account and no
-- tenant, and the single-use expiring token is the whole credential. Under the
-- tenant_isolation policy that lookup matches nothing (no tenant is bound), so
-- the row is invisible and every customer gets a 404.
--
-- WHAT THIS ADMITS, AND NOTHING MORE: a session that sets the transaction-local
-- `app.csat_token` can read and update exactly the survey whose token equals it.
-- No tenant is invented, no table is opened up, and no cross-tenant switch is
-- flipped for the transaction. Every other row on this table stays invisible
-- without a tenant, exactly as before.
--
-- WHY NOT app.cross_tenant: that flag disables the policies for the whole
-- transaction. This is narrower on purpose: one row, on one table, chosen by an
-- unguessable single-use credential.
--
-- FAIL CLOSED, EXPLICITLY: current_setting(..., true) is NULL when the setting
-- was never set, and NULLIF turns an empty string into NULL too, so unset, empty
-- and non-matching all admit nothing. The comparison is `token = NULLIF(...)`,
-- never a bare equality against current_setting, because '' would otherwise
-- match a row whose token is ''. Three of those cases are tests in
-- services/ticket-service/src/__tests__/tenant-isolation.test.ts.
--
-- WHAT WOULD BREAK IT: dropping this policy or the app.csat_token binding in
-- csat.service.ts (the public link 404s for every customer); widening the
-- predicate to a LIKE or a prefix match (one token would admit a family of
-- rows); setting app.csat_token at session scope instead of transaction scope
-- (a pooled connection would carry one customer's token into the next request);
-- or adding a second public route that reads this table without its own token
-- binding.
--
-- Idempotent: safe to re-run.
-- ============================================================================

DROP POLICY IF EXISTS csat_public_token_select ON "CsatSurvey";
CREATE POLICY csat_public_token_select ON "CsatSurvey"
  FOR SELECT
  USING (
    token = NULLIF(current_setting('app.csat_token', true), '')
  );

DROP POLICY IF EXISTS csat_public_token_update ON "CsatSurvey";
CREATE POLICY csat_public_token_update ON "CsatSurvey"
  FOR UPDATE
  USING (
    token = NULLIF(current_setting('app.csat_token', true), '')
  )
  WITH CHECK (
    token = NULLIF(current_setting('app.csat_token', true), '')
  );
