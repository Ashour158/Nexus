-- Reporting indexes for the CRM database.
--
-- These support the sales reports in services/reporting-service/src/lib/crm-read.
-- They live on the CRM tables, so they belong in services/crm-service/prisma/schema.prisma
-- (which the CRM owner owns). This file is the exact DDL, with the exact names,
-- so the two can never drift apart. Apply it to the CRM database; it is
-- idempotent, and it is safe to run before or after the Prisma schema change.
--
-- Matching Prisma declarations (index names pinned with map:, so a future
-- `prisma migrate dev` produces the same names and no rename drift):
--
--   model Deal {
--     @@index([tenantId, status, actualCloseDate], map: "deal_tenant_status_actual_close_idx")
--     @@index([tenantId, status, expectedCloseDate], map: "deal_tenant_status_expected_close_idx")
--     @@index([tenantId, status, stageId], map: "deal_tenant_status_stage_idx")
--   }
--
--   model Activity {
--     @@index([tenantId, createdAt], map: "activity_tenant_created_idx")
--     @@index([tenantId, ownerId, createdAt], map: "activity_tenant_owner_created_idx")
--   }
--
-- Every index is a plain (non-partial) index on purpose: Prisma cannot express a
-- partial index, so a `WHERE deletedAt IS NULL` index would show up as drift and
-- be dropped by the next migration. The reports filter deletedAt IS NULL in the
-- query instead, which the planner handles as a cheap recheck on the index scan.

-- Win rate and sales cycle: closed deals inside a close-date window.
CREATE INDEX IF NOT EXISTS "deal_tenant_status_actual_close_idx"
  ON "Deal" ("tenantId", "status", "actualCloseDate");

-- Forecast: open deals inside an expected-close window.
CREATE INDEX IF NOT EXISTS "deal_tenant_status_expected_close_idx"
  ON "Deal" ("tenantId", "status", "expectedCloseDate");

-- Open pipeline value grouped by stage (status is in the key so the planner can
-- use one index for "open deals" and never touch the WON/LOST backlog).
CREATE INDEX IF NOT EXISTS "deal_tenant_status_stage_idx"
  ON "Deal" ("tenantId", "status", "stageId");

-- Activity volume bucketed by the week it was logged.
CREATE INDEX IF NOT EXISTS "activity_tenant_created_idx"
  ON "Activity" ("tenantId", "createdAt");

-- Activity volume per rep.
CREATE INDEX IF NOT EXISTS "activity_tenant_owner_created_idx"
  ON "Activity" ("tenantId", "ownerId", "createdAt");
