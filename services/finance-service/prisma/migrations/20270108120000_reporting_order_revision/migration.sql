-- Give each source write a durable clock. Values between revisions are
-- reserved for repairing that exact revision, even if updatedAt collides.
BEGIN;
LOCK TABLE "SalesOrder" IN ACCESS EXCLUSIVE MODE;
-- Capture a constant only after the lock has been acquired. This also
-- avoids a table rewrite for legacy rows during an upgrade.
DO $$
BEGIN
  EXECUTE format('ALTER TABLE "SalesOrder" ADD COLUMN IF NOT EXISTS "reportingRevision" bigint NOT NULL DEFAULT %s',
    (extract(epoch FROM clock_timestamp()) * 1000000)::bigint);
END $$;
ALTER TABLE "SalesOrder" ALTER COLUMN "reportingRevision" SET DEFAULT 0;
-- Existing db-push installations may already have the column but no triggers.
UPDATE "SalesOrder" SET "reportingRevision" = (extract(epoch FROM clock_timestamp()) * 1000000)::bigint
  WHERE "reportingRevision" = 0;

CREATE OR REPLACE FUNCTION reporting_order_clock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW."reportingRevision" := (extract(epoch FROM clock_timestamp()) * 1000000)::bigint;
  IF TG_OP = 'UPDATE' THEN
    NEW."reportingRevision" := greatest(NEW."reportingRevision", OLD."reportingRevision" + 2);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER reporting_order_revision BEFORE INSERT OR UPDATE ON "SalesOrder"
FOR EACH ROW EXECUTE FUNCTION reporting_order_clock();

CREATE OR REPLACE FUNCTION reporting_order_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  src "SalesOrder"%ROWTYPE;
  written_us bigint;
BEGIN
  IF TG_OP = 'UPDATE' AND
    (NEW."accountId", NEW.status, NEW.currency, NEW.total, NEW."dealId", NEW."quoteId") IS NOT DISTINCT FROM
    (OLD."accountId", OLD.status, OLD.currency, OLD.total, OLD."dealId", OLD."quoteId")
  THEN RETURN NULL; END IF;

  IF TG_OP = 'DELETE' THEN src := OLD; ELSE src := NEW; END IF;
  written_us := src."reportingRevision" + CASE WHEN TG_OP = 'DELETE' THEN 2 ELSE 0 END;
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

COMMIT;
