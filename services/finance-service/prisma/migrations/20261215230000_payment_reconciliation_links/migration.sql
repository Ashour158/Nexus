-- Payment reconciliation: money recorded before its document exists.
--
-- A Stripe subscription invoice is created by Stripe on Stripe's schedule, so a
-- charge can arrive before finance has issued the AR invoice it belongs to.
-- Sequencing cannot fix that; the payment has to be recorded against a key we
-- always have - the gateway's payment reference - and attached when the invoice
-- lands. That makes `invoiceId` nullable, which is the accounting state of
-- unapplied cash rather than a workaround.
--
-- The existing backstop, (tenantId, invoiceId, reference) WHERE reference IS NOT
-- NULL, cannot cover the unapplied case: it is keyed on the invoice that does not
-- exist yet. This second partial unique covers it, so a redelivered event cannot
-- record the same gateway payment twice in either state.
ALTER TABLE "Payment" ALTER COLUMN "invoiceId" DROP NOT NULL;

-- Making the relation optional changes what Prisma expects on delete: the old
-- constraint was ON DELETE RESTRICT because the column was required. The
-- replay gate compares the chain against the datamodel and caught the
-- difference, which is the point of it. SET NULL is also the right answer for
-- money: deleting an invoice must not delete the payment, it makes it unapplied
-- cash, which is a state this schema already carries.
ALTER TABLE "Payment" DROP CONSTRAINT IF EXISTS "Payment_invoiceId_fkey";
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_invoiceId_fkey"
  FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE UNIQUE INDEX IF NOT EXISTS "Payment_tenantId_gatewayRef_key"
  ON "Payment" ("tenantId", "gatewayRef")
  WHERE "gatewayRef" IS NOT NULL;

-- Billing's invoice id, so finance can attach a payment to the document it issued
-- for that period, and so billing can record finance's id on its own row. Partial
-- unique per tenant: one AR invoice per billing invoice.
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "externalInvoiceId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "Invoice_tenantId_externalInvoiceId_key"
  ON "Invoice" ("tenantId", "externalInvoiceId")
  WHERE "externalInvoiceId" IS NOT NULL;
