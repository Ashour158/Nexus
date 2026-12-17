BEGIN;
CREATE TABLE "CrmAdminJob" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RUNNING',
  "requestedBy" TEXT NOT NULL,
  "summary" TEXT NOT NULL,
  "input" TEXT,
  "result" TEXT,
  "counts" JSONB,
  "attempts" INTEGER NOT NULL DEFAULT 1,
  "completedAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "CrmAdminJob_id_tenantId_key" ON "CrmAdminJob"("id","tenantId");
CREATE INDEX "CrmAdminJob_tenantId_createdAt_idx" ON "CrmAdminJob"("tenantId","createdAt");
CREATE INDEX "CrmAdminJob_tenantId_status_updatedAt_idx" ON "CrmAdminJob"("tenantId","status","updatedAt");
ALTER TABLE "CrmAdminJob" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "CrmAdminJob"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
    ALTER POLICY tenant_isolation ON "CrmAdminJob" TO nexus_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "CrmAdminJob" TO nexus_app;
  END IF;
END $$;
COMMIT;
