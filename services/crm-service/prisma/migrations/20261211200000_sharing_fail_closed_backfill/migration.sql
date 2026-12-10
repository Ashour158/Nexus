-- ============================================================================
-- Record-level sharing fails closed: give existing tenants an explicit default
-- ============================================================================
--
-- WHY: lib/sharing.ts used to treat a module with no OrgWideDefault row as
-- PUBLIC_READ_WRITE, and every caller skipped the check entirely when the module
-- was "unconfigured". That made the absence of a row mean "everyone in the
-- tenant can read and write everything", which is not a default anyone chose and
-- not one an admin could see. The module now denies when there is no row.
--
-- WHAT THIS DOES: for every tenant that already has records, write the row that
-- expresses today's behaviour. Visibility that used to be implied by an absence
-- becomes a row on the sharing settings screen, which is a thing an admin can
-- read, change and audit. Nothing any existing user could see closes underneath
-- them because of this patch.
--
-- WHAT IT DOES NOT DO: it does not open a module that a tenant deliberately
-- configured. An existing OrgWideDefault row for a (tenant, module) is left
-- exactly as it is; the WHERE NOT EXISTS is the guard, and the ON CONFLICT is the
-- second one against the unique (tenantId, module) index.
--
-- A NEW tenant gets no rows, so it starts PRIVATE on all five modules and an
-- admin widens from the settings screen. That is the fail-closed default the
-- launch gate asks for.
--
-- Modules: the four record types plus activity, which is now a sharing module in
-- its own right (it has an ownerId and was previously readable tenant-wide by
-- anyone holding activities:read).
--
-- Idempotent: safe to re-run. The id is cuid-shaped ('c' + 24 lowercase hex) so
-- the sharing routes, which validate :id as a cuid, accept it.
-- ============================================================================

INSERT INTO "OrgWideDefault" ("id", "tenantId", "module", "accessLevel", "grantHierarchyAccess", "createdAt", "updatedAt")
SELECT
  'c' || substr(md5(t."tenantId" || ':' || m."module" || ':' || clock_timestamp()::text || ':' || random()::text), 1, 24),
  t."tenantId",
  m."module",
  'PUBLIC_READ_WRITE',
  true,
  now(),
  now()
FROM (
  SELECT DISTINCT "tenantId" FROM "Account"
  UNION
  SELECT DISTINCT "tenantId" FROM "Contact"
  UNION
  SELECT DISTINCT "tenantId" FROM "Deal"
  UNION
  SELECT DISTINCT "tenantId" FROM "Lead"
  UNION
  SELECT DISTINCT "tenantId" FROM "Activity"
) AS t
CROSS JOIN (VALUES ('account'), ('contact'), ('deal'), ('lead'), ('activity')) AS m("module")
WHERE NOT EXISTS (
  SELECT 1 FROM "OrgWideDefault" o
   WHERE o."tenantId" = t."tenantId" AND o."module" = m."module"
)
ON CONFLICT DO NOTHING;
