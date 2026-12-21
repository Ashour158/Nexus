BEGIN;
ALTER TABLE "Invoice" ADD COLUMN "creditedAmount" numeric(18,2) NOT NULL DEFAULT 0,
 ADD CONSTRAINT "Invoice_credit_bounds" CHECK ("creditedAmount" = 0 OR
   ("creditedAmount" > 0 AND "creditedAmount" + coalesce("paidAmount",0) + "pendingChequeAmount" + "withholdingAmount" <= total));
CREATE TABLE "InvoiceCredit" (
 id text PRIMARY KEY, "tenantId" text NOT NULL, "invoiceId" text NOT NULL,
 reference text NOT NULL, "reversalOf" text, "lineIndex" integer NOT NULL CHECK ("lineIndex" >= 0),
 currency text NOT NULL, "netAmount" numeric(18,2) NOT NULL, "taxAmount" numeric(18,2) NOT NULL,
 amount numeric(18,2) NOT NULL CHECK (amount = "netAmount" + "taxAmount"),
 reason text NOT NULL, "actorId" text NOT NULL, "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CHECK (("reversalOf" IS NULL AND amount > 0) OR ("reversalOf" IS NOT NULL AND amount < 0)),
 UNIQUE ("tenantId", "invoiceId", reference),
 UNIQUE ("tenantId", "invoiceId", "reversalOf"),
 UNIQUE ("tenantId", "invoiceId", id),
 FOREIGN KEY ("invoiceId","tenantId") REFERENCES "Invoice"(id,"tenantId") ON DELETE RESTRICT ON UPDATE CASCADE,
 FOREIGN KEY ("tenantId","invoiceId","reversalOf") REFERENCES "InvoiceCredit"("tenantId","invoiceId",id)
);
ALTER TABLE "InvoiceCredit" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "InvoiceCredit"
 USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
 WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
-- The common app-role installer grants CRUD to every table on each deploy.
-- Restrictive policies retain append-only semantics after those grants.
CREATE POLICY credit_no_update ON "InvoiceCredit" AS RESTRICTIVE
 FOR UPDATE USING (false) WITH CHECK (false);
CREATE POLICY credit_no_delete ON "InvoiceCredit" AS RESTRICTIVE
 FOR DELETE USING (false);
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
  GRANT SELECT, INSERT ON "InvoiceCredit" TO nexus_app;
  REVOKE DELETE, UPDATE, TRUNCATE ON "InvoiceCredit" FROM nexus_app;
 END IF;
END $$;
COMMIT;
