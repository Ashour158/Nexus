-- ============================================================================
-- The public deal room link: one row, named by its slug
-- ============================================================================
--
-- WHY: GET /api/v1/deal-rooms/:slug/public is the buyer-facing link a customer
-- opens without logging in. There is no JWT and no tenant, so the
-- tenant_isolation policy matches nothing and the room 404s for every external
-- viewer. crm-service previously leaned on exempting DealRoom from the Prisma
-- tenant extension (src/prisma.ts), which is not a database boundary at all: the
-- raw client is the same non-owner role, so the exemption bought nothing once
-- policies are enforced.
--
-- WHAT THIS ADMITS, AND NOTHING MORE: a session that sets the transaction-local
-- `app.deal_room_slug` can read and update exactly the room whose slug equals
-- it. The slug is 128 bits of randomness (randomBytes(16)), it is only created
-- by an authenticated user inside their own tenant, and the row must also be
-- published for the handler to return it.
--
-- FAIL CLOSED: current_setting(..., true) is NULL when unset, and NULLIF turns
-- an empty string into NULL too, so unset, empty and non-matching all admit
-- nothing. Never rewrite this as a bare equality or a LIKE.
--
-- WHAT WOULD BREAK IT: dropping this policy or the binding in
-- deal-room.routes.ts; setting app.deal_room_slug at session scope instead of
-- transaction scope (a pooled connection would carry one buyer's slug into the
-- next request); or shortening the slug.
--
-- Idempotent: safe to re-run.
-- ============================================================================

DROP POLICY IF EXISTS deal_room_public_slug_select ON "DealRoom";
CREATE POLICY deal_room_public_slug_select ON "DealRoom"
  FOR SELECT
  USING (slug = NULLIF(current_setting('app.deal_room_slug', true), ''));

DROP POLICY IF EXISTS deal_room_public_slug_update ON "DealRoom";
CREATE POLICY deal_room_public_slug_update ON "DealRoom"
  FOR UPDATE
  USING (slug = NULLIF(current_setting('app.deal_room_slug', true), ''))
  WITH CHECK (slug = NULLIF(current_setting('app.deal_room_slug', true), ''));

-- ----------------------------------------------------------------------------
-- The room's own rows, reached through the room
-- ----------------------------------------------------------------------------
--
-- The viewer returns the room together with its deal (a required relation), its
-- documents and its items. All three are tenant-scoped by tenant_isolation,
-- which admits nothing with no tenant bound, so before these policies the
-- endpoint failed two ways at once: the required `deal` relation came back null
-- and Prisma raised "Inconsistent query result: Field deal is required to
-- return data, got null instead" (a 500 for every external viewer), and the two
-- list relations silently came back empty, so a buyer would have seen a room
-- with no documents and no action items and no error at all.
--
-- Same rule as the room itself, one hop out: a row is admitted only when it
-- hangs off the published room whose slug is bound in this transaction. The
-- EXISTS subquery reads DealRoom, whose own policies still apply, so this
-- grants nothing beyond what the slug policy already admits.

DROP POLICY IF EXISTS deal_room_public_deal_select ON "Deal";
CREATE POLICY deal_room_public_deal_select ON "Deal"
  FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM "DealRoom" r
    WHERE r."dealId" = "Deal".id
      AND r."isPublished"
      AND r.slug = NULLIF(current_setting('app.deal_room_slug', true), '')
  ));

DROP POLICY IF EXISTS deal_room_public_document_select ON "DealRoomDocument";
CREATE POLICY deal_room_public_document_select ON "DealRoomDocument"
  FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM "DealRoom" r
    WHERE r.id = "DealRoomDocument"."dealRoomId"
      AND r."isPublished"
      AND r.slug = NULLIF(current_setting('app.deal_room_slug', true), '')
  ));

DROP POLICY IF EXISTS deal_room_public_item_select ON "MutualActionItem";
CREATE POLICY deal_room_public_item_select ON "MutualActionItem"
  FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM "DealRoom" r
    WHERE r.id = "MutualActionItem"."dealRoomId"
      AND r."isPublished"
      AND r.slug = NULLIF(current_setting('app.deal_room_slug', true), '')
  ));
