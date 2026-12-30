BEGIN;
ALTER TABLE "ServiceEstimate" ADD COLUMN "coverageRevision" TEXT;
CREATE TABLE "ServiceAdvance" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "invoiceId" TEXT NOT NULL, reference TEXT NOT NULL,
  currency TEXT NOT NULL, amount DECIMAL(19,3) NOT NULL CHECK (amount > 0),
  "receivedAt" TIMESTAMP(3) NOT NULL, "recordedBy" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  status TEXT NOT NULL DEFAULT 'PENDING',
  "verifiedBy" TEXT, "verifiedAt" TIMESTAMP(3), verification TEXT,
  "cancelledBy" TEXT, "cancelledAt" TIMESTAMP(3), cancellation TEXT,
  "paymentId" TEXT, "appliedAt" TIMESTAMP(3),
  FOREIGN KEY ("invoiceId","tenantId") REFERENCES "Invoice"(id,"tenantId") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("paymentId","tenantId") REFERENCES "Payment"(id,"tenantId") ON DELETE RESTRICT,
  CHECK ("verifiedBy" <> "recordedBy" AND "cancelledBy" <> "recordedBy"),
  CHECK (status IN ('PENDING','VERIFIED','CANCELLED','APPLIED')),
  CHECK ((status = 'CANCELLED') = ("cancelledAt" IS NOT NULL AND "cancelledBy" IS NOT NULL AND cancellation IS NOT NULL)),
  CHECK (status NOT IN ('VERIFIED','APPLIED') OR ("verifiedAt" IS NOT NULL AND "verifiedBy" IS NOT NULL AND verification IS NOT NULL)),
  CHECK ((status = 'APPLIED') = ("appliedAt" IS NOT NULL AND "paymentId" IS NOT NULL))
);
CREATE UNIQUE INDEX "ServiceAdvance_tenantId_reference_key" ON "ServiceAdvance"("tenantId",reference);
CREATE UNIQUE INDEX "ServiceAdvance_paymentId_key" ON "ServiceAdvance"("paymentId");
CREATE INDEX "ServiceAdvance_tenantId_invoiceId_idx" ON "ServiceAdvance"("tenantId","invoiceId");
ALTER TABLE "ServiceAdvance" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ServiceAdvance" USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
COMMIT;
