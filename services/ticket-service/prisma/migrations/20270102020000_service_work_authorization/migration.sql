BEGIN;
CREATE TABLE "ServiceWorkAuthorization" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "ticketId" TEXT NOT NULL,
  "serviceCaseRef" TEXT NOT NULL,
  "sourceLine" TEXT NOT NULL CHECK ("sourceLine" LIKE 'DESK:%'),
  category TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount DECIMAL(19,3) NOT NULL CHECK (amount > 0),
  "verifiedById" TEXT NOT NULL,
  "verifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ServiceWorkAuthorization_ticketId_tenantId_fkey"
    FOREIGN KEY ("ticketId", "tenantId") REFERENCES "Ticket" (id, "tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "ServiceWorkAuthorization_tenantId_sourceLine_key"
  ON "ServiceWorkAuthorization" ("tenantId", "sourceLine");
CREATE UNIQUE INDEX "ServiceWorkAuthorization_id_ticketId_tenantId_key"
  ON "ServiceWorkAuthorization" (id, "ticketId", "tenantId");
CREATE INDEX "ServiceWorkAuthorization_tenantId_ticketId_serviceCaseRef_idx"
  ON "ServiceWorkAuthorization" ("tenantId", "ticketId", "serviceCaseRef");
ALTER TABLE "ServiceWorkAuthorization" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ServiceWorkAuthorization"
  USING ("tenantId" = nexus_current_tenant()) WITH CHECK ("tenantId" = nexus_current_tenant());
ALTER TABLE "TicketServiceEntry" ADD COLUMN "workAuthorizationId" TEXT,
  ADD CONSTRAINT "TicketServiceEntry_workAuthorizationId_ticketId_tenantId_fkey"
    FOREIGN KEY ("workAuthorizationId", "ticketId", "tenantId")
    REFERENCES "ServiceWorkAuthorization" (id, "ticketId", "tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX "TicketServiceEntry_workAuthorizationId_ticketId_tenantId_key"
  ON "TicketServiceEntry" ("workAuthorizationId", "ticketId", "tenantId");
CREATE FUNCTION validate_service_work_authorization() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'Work authorizations are immutable'; END IF;
  IF NEW."workAuthorizationId" IS NOT NULL THEN
    IF NOT EXISTS (SELECT FROM "ServiceWorkAuthorization" a
      WHERE a.id = NEW."workAuthorizationId" AND a."tenantId" = NEW."tenantId" AND a."ticketId" = NEW."ticketId"
        AND a."sourceLine" = NEW."sourceLine" AND a.category = NEW.category AND a.currency = NEW.currency
        AND a.amount = NEW.amount AND NEW."reversalOfId" IS NULL) THEN
      RAISE EXCEPTION 'Invalid service work authorization';
    END IF;
  ELSIF NEW."sourceLine" LIKE 'DESK:%' THEN RAISE EXCEPTION 'Authorization required';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER service_authorization_check BEFORE INSERT ON "TicketServiceEntry"
  FOR EACH ROW EXECUTE FUNCTION validate_service_work_authorization();
CREATE TRIGGER service_authorization_immutable BEFORE UPDATE OR DELETE ON "ServiceWorkAuthorization"
  FOR EACH ROW EXECUTE FUNCTION validate_service_work_authorization();
COMMIT;
