BEGIN;
ALTER TABLE "DeliveredUnit"
  ADD COLUMN "warrantyUntil" TIMESTAMP(3),
  ADD COLUMN "maintenanceIntervalDays" INTEGER CHECK ("maintenanceIntervalDays" BETWEEN 1 AND 3650),
  ADD COLUMN "replacesUnitId" TEXT,
  ADD COLUMN "retiredAt" TIMESTAMP(3),
  ADD COLUMN "retiredById" TEXT,
  ADD COLUMN "retirementReason" TEXT;
CREATE UNIQUE INDEX "DeliveredUnit_id_tenantId_key" ON "DeliveredUnit" (id, "tenantId");
CREATE UNIQUE INDEX "DeliveredUnit_tenantId_replacesUnitId_key" ON "DeliveredUnit" ("tenantId", "replacesUnitId");
CREATE TABLE "DeskUnitDispatch" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "unitId" TEXT NOT NULL, "orderId" TEXT NOT NULL,
  "accountId" TEXT NOT NULL, "actorId" TEXT NOT NULL, "pairId" TEXT NOT NULL, epoch INTEGER NOT NULL,
  "deskTenantId" TEXT NOT NULL, "deskOrigin" TEXT NOT NULL, predecessor TEXT,
  action TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', attempts INTEGER NOT NULL DEFAULT 0,
  "nextAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "assetId" TEXT, "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DeskUnitDispatch_unitId_tenantId_fkey" FOREIGN KEY ("unitId", "tenantId")
    REFERENCES "DeliveredUnit" (id, "tenantId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "DeskUnitDispatch_tenantId_unitId_action_key" ON "DeskUnitDispatch" ("tenantId", "unitId", action);
CREATE INDEX "DeskUnitDispatch_tenantId_status_nextAt_idx" ON "DeskUnitDispatch" ("tenantId", status, "nextAt");
ALTER TABLE "DeskUnitDispatch" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "DeskUnitDispatch"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
COMMIT;
