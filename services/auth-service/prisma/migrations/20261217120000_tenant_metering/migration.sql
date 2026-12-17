BEGIN;
-- CreateTable
CREATE TABLE "TenantEntitlement" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "plan" TEXT NOT NULL,
    "limits" JSONB NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantEntitlement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UsageCounter" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "metric" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "used" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UsageCounter_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UsageClaim" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "metric" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UsageClaim_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TenantEntitlement_tenantId_key" ON "TenantEntitlement"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "TenantEntitlement_id_tenantId_key" ON "TenantEntitlement"("id", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "UsageCounter_id_tenantId_key" ON "UsageCounter"("id", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "UsageCounter_tenantId_metric_period_key" ON "UsageCounter"("tenantId", "metric", "period");

-- CreateIndex
CREATE INDEX "UsageClaim_tenantId_expiresAt_idx" ON "UsageClaim"("tenantId", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "UsageClaim_id_tenantId_key" ON "UsageClaim"("id", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "UsageClaim_tenantId_metric_keyHash_key" ON "UsageClaim"("tenantId", "metric", "keyHash");
ALTER TABLE "UsageCounter" ADD CONSTRAINT "usage_nonnegative" CHECK ("used" >= 0);

ALTER TABLE "TenantEntitlement" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TenantEntitlement"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "UsageCounter" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "UsageCounter"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "UsageClaim" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "UsageClaim"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
    ALTER POLICY tenant_isolation ON "TenantEntitlement" TO nexus_app;
    ALTER POLICY tenant_isolation ON "UsageCounter" TO nexus_app;
    ALTER POLICY tenant_isolation ON "UsageClaim" TO nexus_app;
  END IF;
END $$;

COMMIT;
