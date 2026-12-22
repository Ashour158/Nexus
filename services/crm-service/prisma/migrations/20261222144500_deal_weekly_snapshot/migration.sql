-- The tenant posture pass installs the usual tenant_isolation policy.
CREATE TABLE "DealWeeklySnapshot" (
  "tenantId" TEXT NOT NULL, "dealId" TEXT NOT NULL, "weekStart" DATE NOT NULL,
  "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "stageId" TEXT NOT NULL, "stageName" TEXT NOT NULL,
  "amount" DECIMAL(18,2) NOT NULL, "currency" TEXT NOT NULL,
  "expectedCloseDate" TIMESTAMP(3), "probability" INTEGER NOT NULL,
  "status" "DealStatus" NOT NULL,
  PRIMARY KEY ("tenantId","dealId","weekStart")
);
ALTER TABLE "DealWeeklySnapshot" ENABLE ROW LEVEL SECURITY;
CREATE INDEX "DealWeeklySnapshot_tenantId_weekStart_idx" ON "DealWeeklySnapshot" ("tenantId","weekStart");
