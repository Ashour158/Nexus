-- The explicit link between billing's Stripe-facing invoice and finance's AR
-- invoice. They are different documents with independent ids and independent
-- per-tenant number sequences, so nothing about them can be matched by value;
-- this column is the link, and payment.received carries both ids because of it.
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "financeInvoiceId" TEXT;

CREATE INDEX IF NOT EXISTS "Invoice_tenantId_financeInvoiceId_idx"
  ON "Invoice" ("tenantId", "financeInvoiceId");
