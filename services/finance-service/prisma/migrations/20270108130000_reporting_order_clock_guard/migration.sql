-- Keep the reporting revision stable on edits that do not enqueue a
-- snapshot. Match exactly the reporting_order_change field predicate.
BEGIN;
CREATE OR REPLACE FUNCTION reporting_order_clock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND
    (NEW."accountId", NEW.status, NEW.currency, NEW.total, NEW."dealId", NEW."quoteId") IS NOT DISTINCT FROM
    (OLD."accountId", OLD.status, OLD.currency, OLD.total, OLD."dealId", OLD."quoteId")
  THEN
    NEW."reportingRevision" := OLD."reportingRevision";
    RETURN NEW;
  END IF;
  NEW."reportingRevision" := (extract(epoch FROM clock_timestamp()) * 1000000)::bigint;
  IF TG_OP = 'UPDATE' THEN
    NEW."reportingRevision" := greatest(NEW."reportingRevision", OLD."reportingRevision" + 2);
  END IF;
  RETURN NEW;
END $$;

ALTER TRIGGER reporting_order_revision ON "SalesOrder" RENAME TO reporting_order_guarded_revision;
COMMIT;
