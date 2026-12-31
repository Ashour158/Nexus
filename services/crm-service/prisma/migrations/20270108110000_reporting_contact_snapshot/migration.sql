-- The row lock orders financial and ownership changes even when several
-- transactions share the same updatedAt. Never put contact PII in reporting.
CREATE OR REPLACE FUNCTION reporting_contact_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  src "Contact"%ROWTYPE;
  written_us bigint := (extract(epoch FROM clock_timestamp()) * 1000000)::bigint;
BEGIN
  IF TG_OP = 'UPDATE' AND
    (NEW."accountId", NEW."ownerId", NEW."isActive", NEW."deletedAt") IS NOT DISTINCT FROM
    (OLD."accountId", OLD."ownerId", OLD."isActive", OLD."deletedAt")
  THEN RETURN NULL; END IF;

  IF TG_OP = 'DELETE' THEN src := OLD; ELSE src := NEW; END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND NEW."updatedAt" = OLD."updatedAt") THEN
    SELECT greatest(written_us, max((payload->>'writtenUs')::bigint) + 1)
      INTO written_us FROM "OutboxMessage"
      WHERE "tenantId" = src."tenantId" AND "aggregateId" = src.id
        AND "eventType" = 'reporting.contact_snapshot';
  END IF;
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

DROP TRIGGER IF EXISTS reporting_contact_delta ON "Contact";
CREATE TRIGGER reporting_contact_delta AFTER INSERT OR UPDATE OR DELETE ON "Contact"
FOR EACH ROW EXECUTE FUNCTION reporting_contact_change();
