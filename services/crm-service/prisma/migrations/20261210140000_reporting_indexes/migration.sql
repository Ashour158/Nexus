-- Reporting read-path indexes (declared in schema.prisma with the same names).
-- Hand-written so they are safe to re-run: the reporting service reads the CRM
-- database directly and these are the five predicates its sales reports filter on.
CREATE INDEX IF NOT EXISTS "deal_tenant_status_actual_close_idx" ON "Deal" ("tenantId", "status", "actualCloseDate");
CREATE INDEX IF NOT EXISTS "deal_tenant_status_expected_close_idx" ON "Deal" ("tenantId", "status", "expectedCloseDate");
CREATE INDEX IF NOT EXISTS "deal_tenant_status_stage_idx" ON "Deal" ("tenantId", "status", "stageId");
CREATE INDEX IF NOT EXISTS "activity_tenant_created_idx" ON "Activity" ("tenantId", "createdAt");
CREATE INDEX IF NOT EXISTS "activity_tenant_owner_created_idx" ON "Activity" ("tenantId", "ownerId", "createdAt");
