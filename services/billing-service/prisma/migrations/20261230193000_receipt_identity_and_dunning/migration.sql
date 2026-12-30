-- First run prisma/receipt-preflight.sql as the migration owner. A conflict
-- aborts the whole migration. Never delete, merge or reverse money automatically.
BEGIN;
SET LOCAL row_security = off;

ALTER TABLE "Payment" ADD COLUMN "reference" TEXT, ADD COLUMN "idempotencyKey" TEXT;
UPDATE "Payment"
   SET "reference" = NULLIF(upper(btrim(metadata->>'reference')), ''),
       "idempotencyKey" = NULLIF(btrim(metadata->>'idempotencyKey'), '')
 WHERE metadata ?| ARRAY['reference', 'idempotencyKey'];

CREATE UNIQUE INDEX "Payment_tenantId_reference_key" ON "Payment" ("tenantId", "reference");
CREATE UNIQUE INDEX "Payment_tenantId_idempotencyKey_key" ON "Payment" ("tenantId", "idempotencyKey");
-- Original requests may have discarded the reference entirely. Keep those
-- records for reconciliation, but reject unidentified new receipts, including
-- from an old service instance during a rolling deployment.
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_completed_identity"
  CHECK ("status" <> 'COMPLETED' OR NULLIF(btrim("reference"), '') IS NOT NULL
    OR NULLIF(btrim("idempotencyKey"), '') IS NOT NULL
    OR NULLIF(btrim("stripePaymentIntentId"), '') IS NOT NULL) NOT VALID;

ALTER TABLE "Subscription" ADD COLUMN "preDunningStatus" TEXT,
                           ADD COLUMN "dunningExpiredAt" TIMESTAMP(3);
CREATE INDEX "Invoice_tenantId_subscriptionId_dueDate_idx" ON "Invoice" ("tenantId", "subscriptionId", "dueDate");
COMMIT;
