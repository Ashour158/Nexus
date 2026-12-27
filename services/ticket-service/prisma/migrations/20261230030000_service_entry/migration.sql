-- CreateTable
CREATE TABLE "TicketServiceEntry" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "amount" DECIMAL(19,3) NOT NULL,
    "currency" TEXT NOT NULL,
    "sourceLine" TEXT,
    "reason" TEXT,
    "reversalOfId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TicketServiceEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TicketServiceEntry_tenantId_ticketId_createdAt_id_idx" ON "TicketServiceEntry"("tenantId", "ticketId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "TicketServiceEntry_id_ticketId_tenantId_key" ON "TicketServiceEntry"("id", "ticketId", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "TicketServiceEntry_reversalOfId_ticketId_tenantId_key" ON "TicketServiceEntry"("reversalOfId", "ticketId", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "TicketServiceEntry_tenantId_requestId_key" ON "TicketServiceEntry"("tenantId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "TicketServiceEntry_tenantId_sourceLine_key" ON "TicketServiceEntry"("tenantId", "sourceLine");

-- AddForeignKey
ALTER TABLE "TicketServiceEntry" ADD CONSTRAINT "TicketServiceEntry_ticketId_tenantId_fkey" FOREIGN KEY ("ticketId", "tenantId") REFERENCES "Ticket"("id", "tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "TicketServiceEntry" ADD CONSTRAINT "TicketServiceEntry_reversalOfId_ticketId_tenantId_fkey" FOREIGN KEY ("reversalOfId", "ticketId", "tenantId") REFERENCES "TicketServiceEntry"("id", "ticketId", "tenantId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Ledger entries stay append-only. Reversals must exactly offset one original.
ALTER TABLE "TicketServiceEntry" ADD CONSTRAINT "ticket_service_posting" CHECK (
    amount > 0 AND amount <> 'NaN'::numeric AND currency ~ '^[A-Z]{3}$'
    AND category IN ('LABOR', 'PARTS', 'TRAVEL', 'VENDOR', 'OTHER', 'REVENUE')
    AND ( ("reversalOfId" IS NULL AND "sourceLine" IS NOT NULL AND length(trim("sourceLine")) > 0 AND reason IS NULL)
       OR ("reversalOfId" IS NOT NULL AND "sourceLine" IS NULL AND reason IS NOT NULL AND length(trim(reason)) > 0) )
);

CREATE FUNCTION validate_ticket_service_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'Service entries must be reversed, never modified'; END IF;
  IF NEW."reversalOfId" IS NOT NULL AND NOT EXISTS (
    SELECT FROM "TicketServiceEntry" original
    WHERE original.id = NEW."reversalOfId" AND original."tenantId" = NEW."tenantId"
      AND original."ticketId" = NEW."ticketId" AND original."reversalOfId" IS NULL
      AND original.amount = NEW.amount AND original.currency = NEW.currency AND original.category = NEW.category
  ) THEN RAISE EXCEPTION 'Invalid ticket service reversal'; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER ticket_service_entry_append_only BEFORE INSERT OR UPDATE OR DELETE
ON "TicketServiceEntry" FOR EACH ROW EXECUTE FUNCTION validate_ticket_service_entry();

ALTER TABLE "TicketServiceEntry" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TicketServiceEntry"
  USING ("tenantId" = nexus_current_tenant())
  WITH CHECK ("tenantId" = nexus_current_tenant());
