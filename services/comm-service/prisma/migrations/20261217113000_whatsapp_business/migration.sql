BEGIN;
-- CreateTable
CREATE TABLE "WhatsAppConsent" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "phoneNumberId" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "granted" BOOLEAN NOT NULL,
    "evidence" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WhatsAppConsent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppTemplate" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppQuoteApproval" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "phoneNumberId" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "quoteId" TEXT NOT NULL,
    "quoteHash" TEXT NOT NULL,
    "requestedBy" TEXT NOT NULL,
    "provider" TEXT,
    "legalEntityId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "otpHash" TEXT,
    "otpExpiresAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'OFFERED',
    "approvedAt" TIMESTAMP(3),
    "messageId" TEXT,
    "result" JSONB,
    "deliveredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsAppQuoteApproval_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WhatsAppConsent_tenantId_phoneNumberId_recipient_occurredAt_idx" ON "WhatsAppConsent"("tenantId", "phoneNumberId", "recipient", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppConsent_id_tenantId_key" ON "WhatsAppConsent"("id", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppTemplate_id_tenantId_key" ON "WhatsAppTemplate"("id", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppTemplate_tenantId_wabaId_name_language_key" ON "WhatsAppTemplate"("tenantId", "wabaId", "name", "language");

-- CreateIndex
CREATE INDEX "WhatsAppQuoteApproval_tenantId_phoneNumberId_recipient_stat_idx" ON "WhatsAppQuoteApproval"("tenantId", "phoneNumberId", "recipient", "status");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppQuoteApproval_id_tenantId_key" ON "WhatsAppQuoteApproval"("id", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppQuoteApproval_tenantId_messageId_key" ON "WhatsAppQuoteApproval"("tenantId", "messageId");

ALTER TABLE "WhatsAppConsent" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "WhatsAppConsent"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "WhatsAppTemplate" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "WhatsAppTemplate"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "WhatsAppQuoteApproval" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "WhatsAppQuoteApproval"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

COMMIT;
