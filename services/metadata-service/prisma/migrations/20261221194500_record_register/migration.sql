-- Historic allocations remain untouched. A nullable key uniquely claims each
-- registered record while allowing legacy allocation history for a single ID.
ALTER TABLE "CodingAllocationLog"
  ADD COLUMN "sourceCode" TEXT,
  ADD COLUMN "registrationKey" TEXT,
  ADD COLUMN "archivedAt" TIMESTAMP(3),
  ADD COLUMN "archivedBy" TEXT,
  ADD COLUMN "restoredAt" TIMESTAMP(3),
  ADD COLUMN "restoredBy" TEXT;
CREATE UNIQUE INDEX "CodingAllocationLog_tenantId_entityType_registrationKey_key"
  ON "CodingAllocationLog" ("tenantId", "entityType", "registrationKey");
