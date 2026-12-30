BEGIN;
CREATE TABLE "ServiceEstimate" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "ticketId" TEXT NOT NULL, "accountId" TEXT NOT NULL,
  "quoteId" TEXT NOT NULL, "requestedById" TEXT NOT NULL, "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "approvedById" TEXT, "approvedAt" TIMESTAMP(3), "orderId" TEXT, "approvalDigest" TEXT, "resolutionAt" TIMESTAMP(3),
  CONSTRAINT "ServiceEstimate_quoteId_tenantId_fkey" FOREIGN KEY ("quoteId","tenantId") REFERENCES "Quote" (id,"tenantId")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT independent_release CHECK (
    ("approvedById" IS NULL AND "orderId" IS NULL AND "approvedAt" IS NULL AND "approvalDigest" IS NULL AND "resolutionAt" IS NULL)
    OR ("approvedById" IS NOT NULL AND "approvedById" <> "requestedById" AND "orderId" IS NOT NULL
      AND "approvedAt" IS NOT NULL AND "approvalDigest" IS NOT NULL AND "resolutionAt" IS NOT NULL))
);
CREATE UNIQUE INDEX "ServiceEstimate_tenantId_ticketId_key" ON "ServiceEstimate" ("tenantId", "ticketId");
CREATE UNIQUE INDEX "ServiceEstimate_quoteId_tenantId_key" ON "ServiceEstimate" ("quoteId", "tenantId");
CREATE UNIQUE INDEX "ServiceEstimate_tenantId_orderId_key" ON "ServiceEstimate" ("tenantId", "orderId");
ALTER TABLE "ServiceEstimate" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ServiceEstimate"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
COMMIT;
