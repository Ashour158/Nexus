ALTER TABLE "CommissionStatement"
  ALTER COLUMN "bookedAmount" TYPE DECIMAL(19, 3),
  ALTER COLUMN "adjustmentDue" TYPE DECIMAL(19, 3),
  ALTER COLUMN "baseAmount" TYPE DECIMAL(19, 3),
  ALTER COLUMN "commissionAmount" TYPE DECIMAL(19, 3);
