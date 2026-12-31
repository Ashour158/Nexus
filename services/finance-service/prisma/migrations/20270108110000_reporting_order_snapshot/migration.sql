-- The row lock orders financial and ownership changes even when several
-- transactions share the same updatedAt. Never put contact PII in reporting.
CREATE OR REPLACE FUNCTION reporting_order_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  src "SalesOrder"%ROWTYPE;
  written_us bigint := (extract(epoch FROM clock_timestamp()) * 1000000)::bigint;
BEGIN
  IF TG_OP = 'UPDATE' AND
    (NEW."accountId", NEW.status, NEW.currency, NEW.total, NEW."dealId", NEW."quoteId") IS NOT DISTINCT FROM
    (OLD."accountId", OLD.status, OLD.currency, OLD.total, OLD."dealId", OLD."quoteId")
  THEN RETURN NULL; END IF;

  IF TG_OP = 'DELETE' THEN src := OLD; ELSE src := NEW; END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND NEW."updatedAt" = OLD."updatedAt") THEN
    SELECT greatest(written_us, max((payload->>'writtenUs')::bigint) + 1)
      INTO written_us FROM "OutboxMessage"
      WHERE "tenantId" = src."tenantId" AND "aggregateId" = src.id
        AND "eventType" = 'reporting.order_snapshot';
  END IF;
  INSERT INTO "OutboxMessage" (id, topic, "eventType", "key", "tenantId", "aggregateType",
    "aggregateId", headers, payload, status, "createdAt", "updatedAt")
  VALUES (gen_random_uuid()::text, 'nexus.analytics.events', 'reporting.order_snapshot',
    src.id, src."tenantId", 'order', src.id,
    jsonb_build_object('eventType', 'reporting.order_snapshot', 'tenantId', src."tenantId", 'source', 'finance-service'),
    jsonb_build_object('tenantId', src."tenantId", 'id', src.id, 'accountId', src."accountId",
      'dealId', src."dealId", 'quoteId', src."quoteId", 'currency', src.currency,
      'total', src.total::text, 'status', src.status,
      'createdAt', to_char(src."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'updatedAt', to_char(src."updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'writtenUs', written_us),
    'PENDING', now(), now());
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS reporting_order_delta ON "SalesOrder";
CREATE TRIGGER reporting_order_delta AFTER INSERT OR UPDATE ON "SalesOrder"
FOR EACH ROW EXECUTE FUNCTION reporting_order_change();
