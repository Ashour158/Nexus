-- Do not fabricate historical issue or send times from draft creation.
ALTER TABLE "Invoice"
  ADD COLUMN "issuedAt" TIMESTAMP(3),
  ADD COLUMN "sentAt" TIMESTAMP(3),
  ADD COLUMN "voidedAt" TIMESTAMP(3),
  ADD COLUMN "overdueAt" TIMESTAMP(3),
  ADD COLUMN "clearedAt" TIMESTAMP(3),
  ADD COLUMN "submissionRef" TEXT,
  ADD COLUMN "submissionState" TEXT;
CREATE INDEX "Invoice_tenantId_status_dueDate_idx" ON "Invoice" ("tenantId", "status", "dueDate");
ALTER TABLE "ZatcaSubmission" ADD COLUMN "legalEntityId" TEXT, ADD COLUMN "documentSnapshot" JSONB;
UPDATE "Invoice" i SET "submissionState" = z.status, "submissionRef" = z."zatcaUuid"
FROM "ZatcaSubmission" z WHERE z."tenantId" = i."tenantId" AND z."invoiceId" = i.id
  AND z.status IN ('CLEARED','REPORTED','SUBMITTED');
