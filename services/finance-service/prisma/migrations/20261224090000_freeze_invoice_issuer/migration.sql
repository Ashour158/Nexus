-- Never infer a historical seller from the current tenant default.
ALTER TABLE "Invoice" ADD COLUMN "issuerSnapshot" JSONB;

ALTER TABLE "Contract" ALTER COLUMN "renewalTermDays" SET DEFAULT 365;
