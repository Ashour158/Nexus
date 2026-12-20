CREATE TABLE "CrmImportIdentity" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "module" TEXT NOT NULL,
  "keyHash" TEXT NOT NULL,
  "sourceJobId" TEXT NOT NULL,
  "recordId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CrmImportIdentity_tenantId_module_keyHash_key" ON "CrmImportIdentity" ("tenantId","module","keyHash");
CREATE UNIQUE INDEX "CrmImportIdentity_id_tenantId_key" ON "CrmImportIdentity" ("id","tenantId");
CREATE INDEX "CrmImportIdentity_tenantId_sourceJobId_idx" ON "CrmImportIdentity" ("tenantId","sourceJobId");
