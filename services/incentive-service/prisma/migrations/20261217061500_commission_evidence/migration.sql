ALTER TYPE "CommissionBasis" ADD VALUE IF NOT EXISTS 'CASH';
ALTER TABLE "CommissionPlan" ADD COLUMN IF NOT EXISTS "settlementPercent" INTEGER NOT NULL DEFAULT 100;
ALTER TABLE "CommissionStatement"
  ADD COLUMN IF NOT EXISTS "basis" "CommissionBasis",
  ADD COLUMN IF NOT EXISTS "holdReason" TEXT,
  ADD COLUMN IF NOT EXISTS "bookedAmount" DECIMAL(18,2),
  ADD COLUMN IF NOT EXISTS "settlementPercent" INTEGER,
  ADD COLUMN IF NOT EXISTS "adjustmentDue" DECIMAL(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "evidence" JSONB;
-- Never carry forward an award whose margin may have defaulted to revenue.
UPDATE "CommissionStatement" s SET "basis" = p."basis",
  "holdReason" = CASE WHEN p."basis" = 'MARGIN' THEN 'Legacy margin requires reconciliation' ELSE NULL END
FROM "CommissionPlan" p WHERE p.id = s."planId" AND p."tenantId" = s."tenantId" AND s."basis" IS NULL;
