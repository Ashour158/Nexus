BEGIN;

-- The latest recorded move into this stage is preferable to a later unrelated edit.
-- Where stage history was never recorded, use the last edit as a conservative start.
ALTER TABLE "Deal" ADD COLUMN "stageEnteredAt" TIMESTAMP(3),
                   ADD COLUMN "rottenAlertedAt" TIMESTAMP(3);
UPDATE "Deal" d SET "stageEnteredAt" = COALESCE((
  SELECT max(f."changedAt") FROM "FieldChangeLog" f
  WHERE f."tenantId" = d."tenantId" AND f."objectType" = 'deal' AND f."objectId" = d.id
    AND f."fieldName" = 'stageId' AND f."newValue" = d."stageId"
), d."updatedAt");
ALTER TABLE "Deal" ALTER COLUMN "stageEnteredAt" SET NOT NULL,
                   ALTER COLUMN "stageEnteredAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX "Deal_open_stage_age" ON "Deal" ("tenantId", "stageEnteredAt", id)
  WHERE status = 'OPEN' AND "deletedAt" IS NULL AND "rottenAlertedAt" IS NULL;

-- Shared by individual, bulk and automation writes. Re-saving the same stage
-- or rescoring the deal cannot advance the clock or re-arm the alert.
CREATE FUNCTION crm_stage_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."stageId" IS DISTINCT FROM NEW."stageId" THEN
    NEW."stageEnteredAt" := clock_timestamp() AT TIME ZONE 'UTC';
    NEW."rottenAlertedAt" := NULL;
  ELSE
    NEW."stageEnteredAt" := OLD."stageEnteredAt";
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER crm_stage_entry BEFORE UPDATE ON "Deal"
  FOR EACH ROW EXECUTE FUNCTION crm_stage_entry();

ALTER TABLE "Activity" ADD COLUMN "completedAt" TIMESTAMP(3);
UPDATE "Activity" SET "completedAt" = LEAST("endDate", "updatedAt") WHERE status = 'COMPLETED';

CREATE FUNCTION crm_activity_completion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'COMPLETED' THEN
    NEW."completedAt" := NULL;
  ELSIF NEW."completedAt" IS NULL THEN
    NEW."completedAt" := clock_timestamp() AT TIME ZONE 'UTC';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER crm_activity_completion BEFORE INSERT OR UPDATE ON "Activity"
  FOR EACH ROW EXECUTE FUNCTION crm_activity_completion();

-- Explicit account takes precedence. Tasks linked only to a deal or contact
-- also contribute. Recalculate the maximum after a reopen, relink or deletion.
CREATE FUNCTION crm_activity_account(t text, a text, d text, c text)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT COALESCE(a,
    (SELECT "accountId" FROM "Deal" WHERE "tenantId" = t AND id = d),
    (SELECT "accountId" FROM "Contact" WHERE "tenantId" = t AND id = c))
$$;

CREATE FUNCTION crm_refresh_account_activity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prior_id text;
  next_id text;
  t text := COALESCE(NEW."tenantId", OLD."tenantId");
  target text;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD."completedAt" IS NOT NULL AND OLD."deletedAt" IS NULL THEN
    prior_id := crm_activity_account(t, OLD."accountId", OLD."dealId", OLD."contactId");
  END IF;
  IF TG_OP <> 'DELETE' AND NEW."completedAt" IS NOT NULL AND NEW."deletedAt" IS NULL THEN
    next_id := crm_activity_account(t, NEW."accountId", NEW."dealId", NEW."contactId");
  END IF;

  -- Serialize competing completions before taking the aggregate snapshot.
  FOR target IN SELECT id FROM "Account" WHERE "tenantId" = t AND id IN (prior_id, next_id)
      ORDER BY id FOR NO KEY UPDATE LOOP
    UPDATE "Account" SET "lastActivityAt" = (
      SELECT max(x."completedAt") FROM "Activity" x
      WHERE x."tenantId" = t AND x."deletedAt" IS NULL AND x."completedAt" IS NOT NULL
        AND (x."accountId" = target OR (x."accountId" IS NULL AND (
          x."dealId" IN (SELECT id FROM "Deal" WHERE "tenantId" = t AND "accountId" = target)
          OR (x."dealId" IS NULL AND x."contactId" IN
              (SELECT id FROM "Contact" WHERE "tenantId" = t AND "accountId" = target))
        )))
    ) WHERE "tenantId" = t AND id = target;
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE TRIGGER crm_refresh_account_activity AFTER INSERT OR DELETE OR UPDATE OF
  status, "completedAt", "deletedAt", "accountId", "dealId", "contactId" ON "Activity"
  FOR EACH ROW EXECUTE FUNCTION crm_refresh_account_activity();

UPDATE "Account" a SET "lastActivityAt" = x.latest FROM (
  SELECT "tenantId", crm_activity_account("tenantId", "accountId", "dealId", "contactId") AS parent,
         max("completedAt") AS latest
  FROM "Activity" WHERE "deletedAt" IS NULL AND "completedAt" IS NOT NULL
  GROUP BY 1, 2
) x WHERE a."tenantId" = x."tenantId" AND a.id = x.parent;

COMMIT;
