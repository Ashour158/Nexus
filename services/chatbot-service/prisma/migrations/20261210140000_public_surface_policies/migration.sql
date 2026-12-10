-- ============================================================================
-- Public chatbot surfaces under row-level security
-- ============================================================================
--
-- Three public entry points live in this service and none of them carries a JWT:
--
--   POST /api/v1/webhooks/telegram      the bot's tenant comes from config
--   POST /api/v1/webhooks/whatsapp      the bot's tenant comes from config
--   POST /api/v1/chat/session           the tenant comes from the embed key
--   POST /api/v1/chat/session/:id/message, GET /api/v1/chat/session/:id
--                                       the tenant comes from the conversation the
--                                       visitor's session token names
--
-- Row-level security compares "tenantId" to app.current_tenant_id. With no JWT
-- there is no tenant, so every one of those writes and reads matched nothing: a
-- webhook dropped the message, and a visitor's first chat message answered 404.
-- Not an error in a log -- a customer-visible failure.
--
-- HOW EACH IS FIXED
-- The four routes whose tenant is already known before any query (the two bot
-- webhooks and the chat session start) bind it with runInTenantScope() and use the
-- tenant-scoped client, so tenant_isolation is the policy in force. No new policy
-- is needed and this migration creates none for them.
--
-- The two session routes cannot do that: the widget sends x-session-token and
-- nothing else, so the tenant is only known after the conversation row is read.
-- They get the same treatment as the portal share link: a read-only pin that
-- admits exactly the conversation whose "sessionToken" matches a transaction-local
-- setting, then the tenant that row carries for everything after it.
--
-- WHY PINS CAN COEXIST WITH THE CATALOG LOOP
-- infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql
-- derives its table list from the catalog and, on every deploy, DROPs and
-- re-creates ONLY the policy named tenant_isolation. Other policies on the table
-- are untouched, and Postgres ORs permissive policies, so this pin survives a
-- redeploy alongside tenant_isolation. Do not widen that loop's DROP to "all
-- policies on the table": it would silently delete every pin in every service.
--
-- ============================================================================
-- ROUTING DATA: WHAT IS DELIBERATELY EXCLUDED FROM TENANT ISOLATION, AND WHY
-- ============================================================================
-- At this commit the bot/phone-number configuration is environment configuration
-- (TELEGRAM_WEBHOOK_TENANT_ID, WHATSAPP_WEBHOOK_TENANT_ID, CHAT_EMBED_KEYS), not a
-- table, so nothing is excluded yet. When multi-bot routing moves into the
-- database it WILL need a table, and that table must be excluded from the
-- catalog-derived loop by design and named in the loop's exclusion list:
--
--   EXCLUDED BY DESIGN (future): chatbot bot / phone-number routing table
--
-- Reason: the loop's rule is "a tenantId column means tenant data", which is right
-- everywhere else. A routing row is the one case where the column means "which
-- tenant owns this bot", not "which tenant is this request". A webhook has to read
-- that row before a tenant exists; with tenant_isolation on it, the lookup returns
-- nothing and every inbound message is dropped -- the same silent 404 class this
-- migration exists to remove.
--
-- The exclusion is only safe while all of the following hold, and any one of them
-- failing means the table comes back under tenant_isolation (and the webhook
-- instead resolves its tenant from a per-tenant URL or verify token):
--   1. The row stays routing data: bot id, phone number id, webhook path, a
--      reference to a secret. An excluded table has NO policy at all, so any code
--      path holding the client can read every row in it.
--   2. No tenant-private payload lands in it (contact data, conversation content,
--      per-tenant secrets in the clear). A secret belongs in a separate
--      tenant-scoped table that the routing row references by id.
--   3. The exclusion is an explicit named entry in the migration, never a dropped
--      tenantId column. A column that disappears makes the loop skip the table
--      implicitly, and nobody reviewing the schema sees the escape.
-- ============================================================================

CREATE OR REPLACE FUNCTION nexus_chat_session_token() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.chat_session_token', true), '')
$$;

ALTER TABLE "Conversation" ENABLE ROW LEVEL SECURITY;

-- Read-only pin: the widget's session token is a random UUID minted at session
-- start and returned to that visitor alone, and it is unique. The route reads the
-- conversation it names, then binds that conversation's tenant for the message
-- writes and the transcript read.
DROP POLICY IF EXISTS chat_session_token_pin ON "Conversation";
CREATE POLICY chat_session_token_pin ON "Conversation"
  USING ("sessionToken" = nexus_chat_session_token())
  WITH CHECK (false);

DO $$
BEGIN
  RAISE NOTICE 'chatbot public surfaces: 1 read-only pin installed (Conversation.sessionToken)';
END $$;
