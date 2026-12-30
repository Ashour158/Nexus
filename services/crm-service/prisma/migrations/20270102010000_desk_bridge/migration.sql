CREATE TABLE "DeskReceipt" (
 "id" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "pairId" TEXT NOT NULL,
 "epoch" INTEGER NOT NULL, "kind" TEXT NOT NULL, "intentId" TEXT NOT NULL,
 "actorId" TEXT NOT NULL, "accountId" TEXT NOT NULL, "digest" TEXT NOT NULL,
 "status" TEXT NOT NULL, "remoteId" TEXT, "reason" TEXT, "dealId" TEXT, "reviewer" TEXT,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "DeskReceipt_tenantId_pairId_epoch_kind_intentId_key"
 ON "DeskReceipt" ("tenantId","pairId","epoch","kind","intentId");
CREATE INDEX "DeskReceipt_tenantId_accountId_kind_status_idx"
 ON "DeskReceipt" ("tenantId","accountId","kind","status");
ALTER TABLE "DeskReceipt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DeskReceipt" FORCE ROW LEVEL SECURITY;
CREATE POLICY desk_receipt_scope ON "DeskReceipt"
 USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id',true),''))
 WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id',true),''));
