ALTER TABLE "Lead" ADD COLUMN "needsAssignment" boolean NOT NULL DEFAULT false,
  ADD COLUMN "assignmentReason" text, ADD COLUMN "firstTouchDueAt" timestamp(3);
CREATE INDEX "Lead_tenantId_needsAssignment_createdAt_idx" ON "Lead"("tenantId", "needsAssignment", "createdAt");
CREATE INDEX "Lead_tenantId_firstTouchDueAt_idx" ON "Lead"("tenantId", "firstTouchDueAt");

-- Preserve deadlines already promised by the native router.
WITH last_route AS (
  SELECT DISTINCT ON ("tenantId","leadId","salesRepId") *
  FROM "LeadRoutingEvent" WHERE "deletedAt" IS NULL
  ORDER BY "tenantId","leadId","salesRepId","createdAt" DESC,id DESC
)
UPDATE "Lead" l SET "assignmentReason" = e.reason,
  "firstTouchDueAt" = CASE WHEN e."alternativeRoutes"->>'dueAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
    THEN (e."alternativeRoutes"->>'dueAt')::timestamptz AT TIME ZONE 'UTC' END
FROM last_route e WHERE e."tenantId"=l."tenantId" AND e."leadId"=l.id AND e."salesRepId"=l."assignedTo";

-- Also cover writers outside leads.service, e.g. assignment rules and merges.
CREATE FUNCTION crm_lead_owner_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."ownerId" IS DISTINCT FROM OLD."ownerId" AND NEW."assignedTo" IS NOT DISTINCT FROM OLD."assignedTo"
     AND NEW."assignmentReason" IS NOT DISTINCT FROM OLD."assignmentReason" THEN
    SELECT id,"territoryId" INTO NEW."assignedTo", NEW."territoryId" FROM "SalesRep"
    WHERE "tenantId" = NEW."tenantId" AND "userId" = NEW."ownerId" AND "isActive" AND "deletedAt" IS NULL;
    NEW."needsAssignment" := false;
    NEW."assignmentReason" := 'Owner changed';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER crm_lead_owner_change BEFORE UPDATE OF "ownerId" ON "Lead"
FOR EACH ROW EXECUTE FUNCTION crm_lead_owner_change();

CREATE FUNCTION crm_sync_lead_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rep record;
BEGIN
  FOR rep IN SELECT id,"tenantId","userId" FROM "SalesRep"
    WHERE "tenantId" = COALESCE(NEW."tenantId", OLD."tenantId")
      AND id IN (OLD."assignedTo", NEW."assignedTo")
    ORDER BY id FOR UPDATE
  LOOP
    UPDATE "SalesRep" SET "activeLeads" = (
      SELECT count(*) FROM "Lead" WHERE "tenantId"=rep."tenantId" AND "assignedTo"=rep.id AND "ownerId"=rep."userId"
        AND "deletedAt" IS NULL AND "convertedAt" IS NULL AND status IN ('NEW','ASSIGNED','WORKING','QUALIFIED')
    ) WHERE "tenantId"=rep."tenantId" AND id=rep.id;
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE TRIGGER crm_sync_lead_capacity AFTER INSERT OR DELETE OR UPDATE OF "ownerId", "assignedTo", "status", "convertedAt", "deletedAt" ON "Lead"
FOR EACH ROW EXECUTE FUNCTION crm_sync_lead_capacity();
