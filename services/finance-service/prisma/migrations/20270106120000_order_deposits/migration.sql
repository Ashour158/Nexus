BEGIN;
ALTER TABLE "ServiceAdvance"
  ALTER COLUMN "invoiceId" DROP NOT NULL,
  ADD COLUMN "orderId" TEXT,
  ADD COLUMN "refundReference" TEXT,
  ADD COLUMN "refundAt" TIMESTAMP(3),
  ADD COLUMN "refundRecordedBy" TEXT,
  ADD COLUMN "refundReason" TEXT,
  ADD COLUMN "refundVerifiedBy" TEXT,
  ADD COLUMN "refundVerifiedAt" TIMESTAMP(3),
  ADD COLUMN "refundVerification" TEXT,
  ADD FOREIGN KEY ("orderId","tenantId") REFERENCES "SalesOrder"(id,"tenantId") ON DELETE RESTRICT ON UPDATE CASCADE,
  DROP CONSTRAINT "ServiceAdvance_status_check",
  ADD CHECK (status IN ('PENDING','VERIFIED','CANCELLED','APPLIED','REFUND_PENDING','REFUNDED')),
  ADD CHECK ("invoiceId" IS NOT NULL OR "orderId" IS NOT NULL),
  ADD CHECK ((status IN ('REFUND_PENDING','REFUNDED')) = ("refundReference" IS NOT NULL AND "refundRecordedBy" IS NOT NULL AND "refundAt" IS NOT NULL AND "refundReason" IS NOT NULL AND "verifiedAt" IS NOT NULL)),
  ADD CHECK ((status = 'REFUNDED') = ("refundVerifiedBy" IS NOT NULL AND "refundVerification" IS NOT NULL AND "refundVerifiedAt" IS NOT NULL)),
  ADD CHECK ("refundRecordedBy" <> "refundVerifiedBy");
CREATE UNIQUE INDEX "ServiceAdvance_tenantId_refundReference_key" ON "ServiceAdvance"("tenantId","refundReference");
CREATE INDEX "ServiceAdvance_tenantId_orderId_idx" ON "ServiceAdvance"("tenantId","orderId");
COMMIT;
