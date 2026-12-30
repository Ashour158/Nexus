-- Earlier pending edits have no reliable revision. Never infer one from the current record.
ALTER TABLE "PendingChange" ADD COLUMN "baseRevision" TIMESTAMP(3);
