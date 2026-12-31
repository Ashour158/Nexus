-- Give each source write a durable clock. Values between revisions are
-- reserved for repairing that exact revision, even if updatedAt collides.
BEGIN;
LOCK TABLE "Contact" IN ACCESS EXCLUSIVE MODE;
-- Capture a constant only after the lock has been acquired. This also
-- avoids a table rewrite for legacy rows during an upgrade.
DO $$
BEGIN
  EXECUTE format('ALTER TABLE "Contact" ADD COLUMN IF NOT EXISTS "reportingRevision" bigint NOT NULL DEFAULT %s',
    (extract(epoch FROM clock_timestamp()) * 1000000)::bigint);
END $$;
ALTER TABLE "Contact" ALTER COLUMN "reportingRevision" SET DEFAULT 0;
-- Existing db-push installations may already have the column but no triggers.
UPDATE "Contact" SET "reportingRevision" = (extract(epoch FROM clock_timestamp()) * 1000000)::bigint
  WHERE "reportingRevision" = 0;

CREATE OR REPLACE FUNCTION reporting_contact_clock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW."reportingRevision" := (extract(epoch FROM clock_timestamp()) * 1000000)::bigint;
  IF TG_OP = 'UPDATE' THEN
    NEW."reportingRevision" := greatest(NEW."reportingRevision", OLD."reportingRevision" + 2);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER reporting_contact_revision BEFORE INSERT OR UPDATE ON "Contact"
FOR EACH ROW EXECUTE FUNCTION reporting_contact_clock();

CREATE OR REPLACE FUNCTION reporting_contact_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  src "Contact"%ROWTYPE;
  written_us bigint;
BEGIN
  IF TG_OP = 'UPDATE' AND
    (NEW."accountId", NEW."ownerId", NEW."isActive", NEW."deletedAt") IS NOT DISTINCT FROM
    (OLD."accountId", OLD."ownerId", OLD."isActive", OLD."deletedAt")
  THEN RETURN NULL; END IF;

  IF TG_OP = 'DELETE' THEN src := OLD; ELSE src := NEW; END IF;
  written_us := src."reportingRevision" + CASE WHEN TG_OP = 'DELETE' THEN 2 ELSE 0 END;
  INSERT INTO "OutboxMessage" (id, topic, "eventType", "key", "tenantId",
    "aggregateId", headers, payload, status, "createdAt", "updatedAt")
  VALUES (gen_random_uuid()::text, 'nexus.analytics.events', 'reporting.contact_snapshot',
    src.id, src."tenantId", src.id,
    jsonb_build_object('eventType', 'reporting.contact_snapshot', 'tenantId', src."tenantId", 'source', 'crm-service'),
    jsonb_build_object('tenantId', src."tenantId", 'id', src.id, 'accountId', src."accountId",
      'ownerId', src."ownerId", 'isActive', src."isActive",
      'deletedAt', to_char(CASE WHEN TG_OP = 'DELETE' THEN clock_timestamp() AT TIME ZONE 'UTC'
                                ELSE src."deletedAt" END, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'createdAt', to_char(src."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'updatedAt', to_char(src."updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'writtenUs', written_us),
    'PENDING', now(), now());
  RETURN NULL;
END $$;

COMMIT;
