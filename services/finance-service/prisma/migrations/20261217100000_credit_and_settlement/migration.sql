BEGIN;
-- AlterTable
ALTER TABLE "Quote" ADD COLUMN     "renewalContractId" TEXT,
ADD COLUMN     "renewalFor" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Contract" ADD COLUMN     "annualUpliftPct" DECIMAL(7,4) NOT NULL DEFAULT 0,
ADD COLUMN     "renewalDealId" TEXT,
ADD COLUMN     "renewalNoticeDays" INTEGER NOT NULL DEFAULT 30;

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "paymentMilestoneId" TEXT,
ADD COLUMN     "pendingChequeAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
ADD COLUMN     "withholdingAmount" DECIMAL(18,2) NOT NULL DEFAULT 0,
ADD COLUMN     "withholdingRuleId" TEXT;

-- CreateTable
CREATE TABLE "AccountCreditProfile" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "accountId" TEXT NOT NULL,
    "creditLimit" DECIMAL(21,3),
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "maxOverdueDays" INTEGER,
    "holdStatus" TEXT NOT NULL DEFAULT 'ACTIVE',
    "overrideUntil" TIMESTAMP(3),
    "erpSyncedAt" TIMESTAMP(3),
    "externalOpenArBalance" DECIMAL(21,3),
    "overdueAmount" DECIMAL(21,3),
    "oldestOpenInvoiceDate" TIMESTAMP(3),

    CONSTRAINT "AccountCreditProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CreditHoldRecord" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "accountId" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "exposureSnapshot" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "approvalRequestId" TEXT,
    "requestedBy" TEXT,
    "resolvedBy" TEXT,
    "resolutionNote" TEXT,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "CreditHoldRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentSchedule" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "quoteId" TEXT,
    "orderId" TEXT,
    "currency" TEXT NOT NULL,
    "total" DECIMAL(18,3) NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "createdBy" TEXT NOT NULL,

    CONSTRAINT "PaymentSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentMilestone" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "scheduleId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "percentage" DECIMAL(7,4),
    "amount" DECIMAL(18,3) NOT NULL,
    "dueAt" TIMESTAMP(3),
    "invoiceId" TEXT,

    CONSTRAINT "PaymentMilestone_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WithholdingTaxRule" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "legalEntityId" TEXT,
    "taxClassification" TEXT,
    "category" TEXT,
    "ratePercent" DECIMAL(7,4) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT NOT NULL,

    CONSTRAINT "WithholdingTaxRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentProof" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "attachment" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING_FINANCE_VERIFICATION',
    "submittedBy" TEXT NOT NULL,
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reason" TEXT,
    "paymentId" TEXT,

    CONSTRAINT "PaymentProof_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PdcInstrument" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "chequeNumber" TEXT NOT NULL,
    "bankName" TEXT NOT NULL,
    "drawerName" TEXT NOT NULL,
    "issueDate" TIMESTAMP(3) NOT NULL,
    "maturityDate" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RECEIVED',
    "receivedBy" TEXT NOT NULL,
    "depositedAt" TIMESTAMP(3),
    "depositedBy" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" TEXT,
    "reason" TEXT,
    "paymentId" TEXT,

    CONSTRAINT "PdcInstrument_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AccountCreditProfile_tenantId_accountId_key" ON "AccountCreditProfile"("tenantId", "accountId");

-- CreateIndex
CREATE UNIQUE INDEX "AccountCreditProfile_id_tenantId_key" ON "AccountCreditProfile"("id", "tenantId");

-- CreateIndex
CREATE INDEX "CreditHoldRecord_tenantId_accountId_status_idx" ON "CreditHoldRecord"("tenantId", "accountId", "status");

-- CreateIndex
CREATE INDEX "CreditHoldRecord_tenantId_status_createdAt_idx" ON "CreditHoldRecord"("tenantId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CreditHoldRecord_id_tenantId_key" ON "CreditHoldRecord"("id", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentSchedule_tenantId_quoteId_key" ON "PaymentSchedule"("tenantId", "quoteId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentSchedule_tenantId_orderId_key" ON "PaymentSchedule"("tenantId", "orderId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentSchedule_id_tenantId_key" ON "PaymentSchedule"("id", "tenantId");

-- CreateIndex
CREATE INDEX "PaymentMilestone_tenantId_dueAt_idx" ON "PaymentMilestone"("tenantId", "dueAt");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentMilestone_tenantId_scheduleId_position_key" ON "PaymentMilestone"("tenantId", "scheduleId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentMilestone_tenantId_invoiceId_key" ON "PaymentMilestone"("tenantId", "invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentMilestone_id_tenantId_key" ON "PaymentMilestone"("id", "tenantId");

-- CreateIndex
CREATE INDEX "WithholdingTaxRule_tenantId_active_legalEntityId_idx" ON "WithholdingTaxRule"("tenantId", "active", "legalEntityId");

-- CreateIndex
CREATE UNIQUE INDEX "WithholdingTaxRule_id_tenantId_key" ON "WithholdingTaxRule"("id", "tenantId");

-- CreateIndex
CREATE INDEX "PaymentProof_tenantId_invoiceId_status_idx" ON "PaymentProof"("tenantId", "invoiceId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentProof_tenantId_reference_key" ON "PaymentProof"("tenantId", "reference");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentProof_id_tenantId_key" ON "PaymentProof"("id", "tenantId");

-- CreateIndex
CREATE INDEX "PdcInstrument_tenantId_invoiceId_status_idx" ON "PdcInstrument"("tenantId", "invoiceId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PdcInstrument_tenantId_bankName_chequeNumber_key" ON "PdcInstrument"("tenantId", "bankName", "chequeNumber");

-- CreateIndex
CREATE UNIQUE INDEX "PdcInstrument_id_tenantId_key" ON "PdcInstrument"("id", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "Quote_tenantId_renewalContractId_renewalFor_key" ON "Quote"("tenantId", "renewalContractId", "renewalFor");

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_tenantId_paymentMilestoneId_key" ON "Invoice"("tenantId", "paymentMilestoneId");

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_withholdingRuleId_tenantId_fkey" FOREIGN KEY ("withholdingRuleId", "tenantId") REFERENCES "WithholdingTaxRule"("id", "tenantId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_paymentMilestoneId_tenantId_fkey" FOREIGN KEY ("paymentMilestoneId", "tenantId") REFERENCES "PaymentMilestone"("id", "tenantId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentMilestone" ADD CONSTRAINT "PaymentMilestone_scheduleId_tenantId_fkey" FOREIGN KEY ("scheduleId", "tenantId") REFERENCES "PaymentSchedule"("id", "tenantId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentProof" ADD CONSTRAINT "PaymentProof_invoiceId_tenantId_fkey" FOREIGN KEY ("invoiceId", "tenantId") REFERENCES "Invoice"("id", "tenantId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PdcInstrument" ADD CONSTRAINT "PdcInstrument_invoiceId_tenantId_fkey" FOREIGN KEY ("invoiceId", "tenantId") REFERENCES "Invoice"("id", "tenantId") ON DELETE RESTRICT ON UPDATE CASCADE;


-- The legacy full-order uniqueness constraint still covers every ordinary invoice.
-- Installments independently claim their milestone via a tenant-scoped unique key.
DROP INDEX "Invoice_tenantId_orderId_live_key";
CREATE UNIQUE INDEX "Invoice_tenantId_orderId_live_key"
  ON "Invoice" ("tenantId", "orderId")
  WHERE "orderId" IS NOT NULL AND "paymentMilestoneId" IS NULL AND "status" <> 'VOID'::"InvoiceStatus";

ALTER TABLE "AccountCreditProfile" ADD CHECK ("creditLimit" >= 0 AND "maxOverdueDays" >= 0);
ALTER TABLE "PaymentMilestone" ADD CHECK ("amount" > 0 AND "percentage" BETWEEN 0 AND 100);
ALTER TABLE "PaymentProof" ADD CHECK ("amount" > 0);
ALTER TABLE "PdcInstrument" ADD CHECK ("amount" > 0 AND "maturityDate" >= "issueDate");
ALTER TABLE "WithholdingTaxRule" ADD CHECK ("ratePercent" BETWEEN 0 AND 100);
ALTER TABLE "Invoice" ADD CHECK ("withholdingAmount" >= 0 AND "pendingChequeAmount" >= 0);

ALTER TABLE "AccountCreditProfile" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AccountCreditProfile"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "CreditHoldRecord" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "CreditHoldRecord"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "PaymentSchedule" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PaymentSchedule"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "PaymentMilestone" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PaymentMilestone"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "PaymentProof" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PaymentProof"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "PdcInstrument" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PdcInstrument"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE "WithholdingTaxRule" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "WithholdingTaxRule"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));

COMMIT;
