-- Every writer (including RFQ conversion and discount decisions) goes through
-- this table. Queue the committed financial state without issuing a sales event.
CREATE OR REPLACE FUNCTION reporting_quote_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  written_us bigint := (extract(epoch FROM clock_timestamp()) * 1000000)::bigint;
BEGIN
  IF TG_OP = 'UPDATE' AND
    (NEW.status, NEW.total, NEW.currency, NEW."dealId", NEW."accountId", NEW."archivedAt")
    IS NOT DISTINCT FROM
    (OLD.status, OLD.total, OLD.currency, OLD."dealId", OLD."accountId", OLD."archivedAt")
  THEN RETURN NULL; END IF;

  -- The quote row lock serializes changes. A request and rejection can share
  -- both version and millisecond, even on hosts with a coarse system clock.
  IF TG_OP = 'UPDATE' AND NEW."updatedAt" = OLD."updatedAt" THEN
    SELECT greatest(written_us, max((payload->>'writtenUs')::bigint) + 1)
      INTO written_us FROM "OutboxMessage"
      WHERE "tenantId" = NEW."tenantId" AND "aggregateId" = NEW.id
        AND "eventType" = 'reporting.quote_snapshot';
  END IF;

  INSERT INTO "OutboxMessage" (id, topic, "eventType", "key", "tenantId", "aggregateType",
    "aggregateId", headers, payload, status, "createdAt", "updatedAt")
  VALUES (gen_random_uuid()::text, 'nexus.analytics.events', 'reporting.quote_snapshot',
    NEW.id, NEW."tenantId", 'quote', NEW.id,
    jsonb_build_object('eventType', 'reporting.quote_snapshot', 'tenantId', NEW."tenantId", 'source', 'finance-service'),
    jsonb_build_object('tenantId', NEW."tenantId", 'id', NEW.id, 'accountId', NEW."accountId",
      'dealId', NEW."dealId", 'currency', NEW.currency, 'total', NEW.total::text, 'status', NEW.status,
      'archived', NEW."archivedAt" IS NOT NULL,
      'createdAt', to_char(NEW."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'updatedAt', to_char(NEW."updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'writtenUs', written_us),
    'PENDING', now(), now());
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS reporting_quote_delta ON "Quote";
CREATE TRIGGER reporting_quote_delta AFTER INSERT OR UPDATE ON "Quote"
FOR EACH ROW EXECUTE FUNCTION reporting_quote_change();
