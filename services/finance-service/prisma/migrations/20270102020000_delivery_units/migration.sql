BEGIN;
ALTER TABLE "OrderFulfillment" ADD COLUMN "acceptanceKey" TEXT;
CREATE UNIQUE INDEX "OrderFulfillment_tenantId_orderId_acceptanceKey_key"
  ON "OrderFulfillment" ("tenantId", "orderId", "acceptanceKey");

CREATE TABLE "DeliveredUnit" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "fulfillmentId" TEXT NOT NULL,
  "lineId" TEXT NOT NULL,
  "productId" TEXT,
  manufacturer TEXT NOT NULL,
  "serialNumber" TEXT NOT NULL,
  site TEXT NOT NULL,
  "acceptedAt" TIMESTAMP(3) NOT NULL,
  "acceptedById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DeliveredUnit_fulfillmentId_tenantId_fkey" FOREIGN KEY ("fulfillmentId", "tenantId")
    REFERENCES "OrderFulfillment" (id, "tenantId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "DeliveredUnit_tenantId_manufacturer_serialNumber_key"
  ON "DeliveredUnit" ("tenantId", manufacturer, "serialNumber");
CREATE INDEX "DeliveredUnit_tenantId_fulfillmentId_idx" ON "DeliveredUnit" ("tenantId", "fulfillmentId");
ALTER TABLE "DeliveredUnit" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "DeliveredUnit"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
COMMIT;
