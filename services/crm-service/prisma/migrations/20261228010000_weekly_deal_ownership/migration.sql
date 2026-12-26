-- Historical ownership cannot be inferred from today's owner.
ALTER TABLE "DealWeeklySnapshot" ADD COLUMN "ownerAtCapture" TEXT;
