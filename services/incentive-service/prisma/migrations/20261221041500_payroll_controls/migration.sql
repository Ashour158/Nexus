ALTER TABLE "CommissionStatement"
  ADD COLUMN "paidBy" TEXT,
  ADD COLUMN "paymentReference" TEXT,
  ADD COLUMN "disputed" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN "disputeHistory" JSONB;
