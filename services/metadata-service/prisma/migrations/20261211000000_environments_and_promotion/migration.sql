-- Environments, staged metadata changes and reviewed promotions.
--
-- Production metadata is never edited in place: a change is recorded against a
-- non-production environment, promoted as a diff, approved by someone other
-- than the requester, and applied in one transaction. Every step leaves a row.

CREATE TABLE "Environment" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Environment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MetadataChange" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "environmentId" TEXT NOT NULL,
    "objectType" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "baseHash" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "promotionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MetadataChange_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MetadataPromotion" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "sourceEnvironment" TEXT NOT NULL,
    "targetEnvironment" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'requested',
    "diff" JSONB NOT NULL DEFAULT '[]',
    "changeIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "requestedBy" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedBy" TEXT,
    "approvedAt" TIMESTAMP(3),
    "rejectedBy" TEXT,
    "rejectedAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "appliedBy" TEXT,
    "appliedAt" TIMESTAMP(3),
    "revertedAt" TIMESTAMP(3),
    "revertedBy" TEXT,
    CONSTRAINT "MetadataPromotion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Environment_tenantId_name_key" ON "Environment"("tenantId", "name");
CREATE INDEX "Environment_tenantId_idx" ON "Environment"("tenantId");
CREATE UNIQUE INDEX "Environment_id_tenantId_key" ON "Environment"("id", "tenantId");
CREATE INDEX "MetadataChange_tenantId_environmentId_status_idx" ON "MetadataChange"("tenantId", "environmentId", "status");
CREATE INDEX "MetadataChange_promotionId_idx" ON "MetadataChange"("promotionId");
CREATE UNIQUE INDEX "MetadataChange_id_tenantId_key" ON "MetadataChange"("id", "tenantId");
CREATE INDEX "MetadataPromotion_tenantId_status_idx" ON "MetadataPromotion"("tenantId", "status");
CREATE UNIQUE INDEX "MetadataPromotion_id_tenantId_key" ON "MetadataPromotion"("id", "tenantId");

-- A promotion applies by natural key, so the natural key must be unique.
-- Without this an upsert can silently update the wrong row.
CREATE UNIQUE INDEX "ValidationRule_tenantId_objectType_name_key"
  ON "ValidationRule"("tenantId", "objectType", "name");
CREATE UNIQUE INDEX "PageLayout_tenantId_module_name_key"
  ON "PageLayout"("tenantId", "module", "name");
CREATE UNIQUE INDEX "LayoutRule_tenantId_layoutId_name_key"
  ON "LayoutRule"("tenantId", "layoutId", "name");
