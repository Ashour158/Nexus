-- ============================================================================
-- A public booking slug, so the availability route stops matching email prefixes
-- ============================================================================
--
-- THE DEFECT THIS REPLACES: GET /api/v1/users/:slug/availability is public and
-- matched `OR: [{ id: slug }, { email: { startsWith: `${slug}@` } }]`, returning
-- the matched row's email and lastName. An unauthenticated caller chose the
-- prefix, so the route was a user-enumeration primitive with the addresses in the
-- response. Under the tenant_isolation policy it also matched nothing, so the
-- route was both broken and unsafe depending on the posture.
--
-- WHAT REPLACES IT: a column carrying no personal data, looked up by exact
-- equality through a SECURITY DEFINER function (see the next migration). The
-- booking page treats the parameter as opaque, so it needs no change.
--
-- THE DEFAULT GENERATES THE VALUE, so every creation path gets one without each
-- of the five user-creation sites having to remember: 12 hex characters of a
-- random UUID, 48 bits. Not a cuid because the id has to exist BEFORE the row is
-- inserted for the Tenant policies to admit the write, and Prisma generates
-- cuids client-side; this value has no such constraint.
--
-- Idempotent: safe to re-run.
-- ============================================================================

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "publicSlug" TEXT;

ALTER TABLE "User"
  ALTER COLUMN "publicSlug" SET DEFAULT substr(replace(gen_random_uuid()::text, '-', ''), 1, 12);

-- Existing rows have no value and no default was applied to them.
UPDATE "User"
   SET "publicSlug" = substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)
 WHERE "publicSlug" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "User_publicSlug_key" ON "User" ("publicSlug");
