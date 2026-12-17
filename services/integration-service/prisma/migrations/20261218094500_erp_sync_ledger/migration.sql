CREATE TABLE "ErpSyncEntry" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "legalEntityId" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "sourceKey" TEXT NOT NULL,
  "externalId" TEXT,
  "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ErpSyncEntry_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ErpSyncEntry_id_tenantId_key" ON "ErpSyncEntry"("id", "tenantId");
CREATE UNIQUE INDEX "ErpSyncEntry_source" ON "ErpSyncEntry"("tenantId", "legalEntityId", "provider", "kind", "sourceKey");
CREATE UNIQUE INDEX "ErpSyncEntry_external" ON "ErpSyncEntry"("tenantId", "legalEntityId", "provider", "kind", "externalId");
CREATE INDEX "ErpSyncEntry_tenantId_status_nextAttemptAt_idx" ON "ErpSyncEntry"("tenantId", "status", "nextAttemptAt");
ALTER TABLE "ErpSyncEntry" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ErpSyncEntry" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ErpSyncEntry"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
