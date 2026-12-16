-- PII is encrypted by the application. Index only the deterministic blind keys.
-- Existing encrypted rows are normalized in the application, never in SQL.
ALTER TABLE "Lead" ADD COLUMN "phoneRaw" TEXT, ADD COLUMN "phoneE164" TEXT, ADD COLUMN "phoneHash" TEXT;
ALTER TABLE "Contact" ADD COLUMN "phoneRaw" TEXT, ADD COLUMN "phoneE164" TEXT, ADD COLUMN "phoneHash" TEXT,
  ADD COLUMN "mobileE164" TEXT, ADD COLUMN "mobileHash" TEXT;

CREATE INDEX "Lead_tenantId_phoneHash_idx" ON "Lead" ("tenantId", "phoneHash");
CREATE INDEX "Contact_tenantId_phoneHash_idx" ON "Contact" ("tenantId", "phoneHash");
CREATE INDEX "Contact_tenantId_mobileHash_idx" ON "Contact" ("tenantId", "mobileHash");
