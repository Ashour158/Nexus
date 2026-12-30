BEGIN;
CREATE TABLE "ServiceLaborReview" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "ticketId" TEXT NOT NULL,
  "entryId" TEXT NOT NULL,
  "shiftLine" TEXT NOT NULL CHECK ("shiftLine" ~ '^[A-Z0-9][A-Z0-9_.:/#-]{2,119}$'),
  "rateReference" TEXT NOT NULL CHECK (length(trim("rateReference")) BETWEEN 3 AND 120),
  "overheadPolicy" TEXT NOT NULL CHECK (length(trim("overheadPolicy")) BETWEEN 3 AND 120),
  "workDate" TEXT NOT NULL CHECK ("workDate" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND "workDate"::DATE <= CURRENT_DATE),
  minutes INTEGER NOT NULL CHECK (minutes BETWEEN 1 AND 1440),
  "hourlyRate" DECIMAL(19,3) NOT NULL CHECK ("hourlyRate" > 0 AND "hourlyRate" <> 'NaN'::numeric),
  "overheadBps" INTEGER NOT NULL CHECK ("overheadBps" BETWEEN 0 AND 1000000),
  "overheadAmount" DECIMAL(21,3) NOT NULL CHECK ("overheadAmount" >= 0),
  currency TEXT NOT NULL,
  "minorDigits" INTEGER NOT NULL CHECK ("minorDigits" BETWEEN 0 AND 3),
  "reviewerId" TEXT NOT NULL CHECK (length(trim("reviewerId")) > 0),
  "reviewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY ("entryId", "ticketId", "tenantId") REFERENCES "TicketServiceEntry" (id, "ticketId", "tenantId")
    ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX "ServiceLaborReview_entryId_ticketId_tenantId_key" ON "ServiceLaborReview" ("entryId","ticketId","tenantId");
CREATE UNIQUE INDEX "ServiceLaborReview_tenantId_shiftLine_key" ON "ServiceLaborReview" ("tenantId","shiftLine");
CREATE INDEX "ServiceLaborReview_tenantId_ticketId_currency_idx" ON "ServiceLaborReview" ("tenantId","ticketId",currency);
ALTER TABLE "ServiceLaborReview" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ServiceLaborReview"
  USING ("tenantId" = nexus_current_tenant()) WITH CHECK ("tenantId" = nexus_current_tenant());

CREATE FUNCTION validate_service_labor_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'Labor reviews are immutable'; END IF;
  IF NOT EXISTS (
    SELECT FROM "TicketServiceEntry" e
    LEFT JOIN "ServiceWorkAuthorization" a ON a.id=e."workAuthorizationId" AND a."tenantId"=e."tenantId"
    WHERE e."tenantId"=NEW."tenantId" AND e."ticketId"=NEW."ticketId" AND e.id=NEW."entryId"
      AND e.category='LABOR' AND e."reversalOfId" IS NULL AND e.currency=NEW.currency
      AND e."actorId"<>NEW."reviewerId" AND a."verifiedById" IS DISTINCT FROM NEW."reviewerId"
      AND e.amount=round(NEW."hourlyRate"*NEW.minutes/60,NEW."minorDigits")
      AND NEW."overheadAmount"=round(e.amount*NEW."overheadBps"/10000,NEW."minorDigits")
      AND NOT EXISTS (SELECT FROM "TicketServiceEntry" r WHERE r."tenantId"=e."tenantId" AND r."reversalOfId"=e.id)
  ) THEN RAISE EXCEPTION 'Invalid labor review'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER service_labor_review_immutable BEFORE INSERT OR UPDATE OR DELETE ON "ServiceLaborReview"
  FOR EACH ROW EXECUTE FUNCTION validate_service_labor_review();
COMMIT;
