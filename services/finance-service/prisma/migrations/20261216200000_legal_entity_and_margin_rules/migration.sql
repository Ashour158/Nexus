-- CreateEnum
CREATE TYPE "TaxComplianceDriver" AS ENUM ('NONE', 'ZATCA_SA_V2', 'ETA_EG_V1', 'FTA_AE_PEPPOL');

-- CreateTable
CREATE TABLE "LegalEntity" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "legalName" TEXT NOT NULL,
    "commercialRegNo" TEXT,
    "taxRegistrationNo" TEXT NOT NULL,
    "countryCode" TEXT NOT NULL DEFAULT 'SA',
    "baseCurrency" TEXT NOT NULL DEFAULT 'SAR',
    "addressJson" JSONB,
    "bankIban" TEXT,
    "bankSwift" TEXT,
    "complianceDriver" "TaxComplianceDriver" NOT NULL DEFAULT 'NONE',
    "complianceConfig" JSONB,
    "encryptedCredentials" TEXT,
    "icvCounter" INTEGER NOT NULL DEFAULT 0,
    "lastInvoiceHash" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LegalEntity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MarginRule" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "legalEntityId" TEXT,
    "priceBookId" TEXT,
    "productCategory" TEXT,
    "productId" TEXT,
    "minMarginPct" DECIMAL(7,4) NOT NULL,
    "warnMarginPct" DECIMAL(7,4),
    "approverRole" TEXT,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MarginRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LegalEntity_tenantId_isActive_idx" ON "LegalEntity"("tenantId", "isActive");

-- CreateIndex
CREATE INDEX "LegalEntity_tenantId_isDefault_idx" ON "LegalEntity"("tenantId", "isDefault");

-- CreateIndex
CREATE UNIQUE INDEX "LegalEntity_tenantId_code_key" ON "LegalEntity"("tenantId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "LegalEntity_id_tenantId_key" ON "LegalEntity"("id", "tenantId");

-- CreateIndex
CREATE INDEX "MarginRule_tenantId_isActive_idx" ON "MarginRule"("tenantId", "isActive");

-- CreateIndex
CREATE INDEX "MarginRule_tenantId_productId_idx" ON "MarginRule"("tenantId", "productId");

-- CreateIndex
CREATE INDEX "MarginRule_tenantId_productCategory_idx" ON "MarginRule"("tenantId", "productCategory");

-- CreateIndex
CREATE UNIQUE INDEX "MarginRule_id_tenantId_key" ON "MarginRule"("id", "tenantId");
