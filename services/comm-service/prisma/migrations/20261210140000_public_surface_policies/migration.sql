-- ============================================================================
-- Public comm surfaces under row-level security: tracking and delivery status
-- ============================================================================
--
-- Two routes in this service carry no JWT:
--
--   POST /api/v1/webhooks/track            email open / click tracking pixel
--   POST /api/v1/whatsapp/webhook/status   Meta delivery-status webhook
--
-- Row-level security compares "tenantId" to app.current_tenant_id, so with no JWT
-- both matched nothing. Neither failure is visible to anyone: the tracking pixel
-- still returns 200 and the open is never recorded; Meta gets its 200 and the
-- message status never advances. Silent data loss on the two signals that tell a
-- sales team whether their mail was read.
--
-- HOW EACH IS FIXED
-- Both routes already receive an identifier for exactly one row, and both now read
-- that row through a read-only pin (a permissive policy that admits the one row the
-- identifier names, by comparing it to a transaction-local setting), then do their
-- writes under the tenant the row carries, through the tenant-scoped client.
--
--   tracking:  app.comm_tracking_message_id  ->  "CommOutbox"."id"
--   status:    app.comm_wamid                ->  "WhatsAppMessage"."externalId"
--
-- WHY THE TRACKING ID IS A CREDENTIAL AND THE WAMID IS NOT
-- The tracking URL carries an HMAC-SHA256 over the message id, keyed with
-- TRACKING_SECRET, and the route verifies it before any query. Holding that token
-- proves the caller was given the link for that message, so the id it names is
-- authenticated data.
--
-- A wamid is NOT a credential: it travels in the payload of the status webhook and
-- anyone who has ever seen a message id knows it. The route therefore verifies
-- Meta's x-hub-signature-256 HMAC over the raw body BEFORE the pin, and refuses
-- with 503 when WHATSAPP_APP_SECRET is unset. Without that check the pin would let
-- anyone who knows a wamid flip a delivery status on a row they do not own.
--
-- PINS ARE READ-ONLY (WITH CHECK (false))
-- No write runs inside a pinned transaction. That is deliberate: the pin exists to
-- answer "which row did this identifier name, and which tenant owns it", and the
-- write that follows must be governed by tenant_isolation like every other write.
--
-- WHY THESE POLICIES SURVIVE A REDEPLOY
-- infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql
-- derives its table list from the catalog and, on every deploy, DROPs and
-- re-creates ONLY the policy named tenant_isolation. Other policies on the table are
-- untouched, and Postgres ORs permissive policies, so these pins keep working next
-- to it. Do not widen that loop's DROP to "all policies on the table".
-- ============================================================================

CREATE OR REPLACE FUNCTION nexus_comm_tracking_message_id() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.comm_tracking_message_id', true), '')
$$;

CREATE OR REPLACE FUNCTION nexus_comm_wamid() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.comm_wamid', true), '')
$$;

ALTER TABLE "CommOutbox" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WhatsAppMessage" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS comm_tracking_message_pin ON "CommOutbox";
CREATE POLICY comm_tracking_message_pin ON "CommOutbox"
  USING ("id" = nexus_comm_tracking_message_id())
  WITH CHECK (false);

DROP POLICY IF EXISTS comm_wamid_pin ON "WhatsAppMessage";
CREATE POLICY comm_wamid_pin ON "WhatsAppMessage"
  USING ("externalId" = nexus_comm_wamid())
  WITH CHECK (false);

DO $$
DECLARE
  covered int;
BEGIN
  SELECT count(*) INTO covered
  FROM pg_policies
  WHERE schemaname = current_schema()
    AND policyname IN ('comm_tracking_message_pin', 'comm_wamid_pin');
  RAISE NOTICE 'comm public surfaces: % read-only pins installed', covered;
END $$;
