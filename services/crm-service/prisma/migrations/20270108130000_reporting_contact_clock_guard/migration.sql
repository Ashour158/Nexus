-- Keep the reporting revision stable on edits that do not enqueue a
-- snapshot. Match exactly the reporting_contact_change field predicate.
BEGIN;
CREATE OR REPLACE FUNCTION reporting_contact_clock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND
    (NEW."accountId", NEW."ownerId", NEW."isActive", NEW."deletedAt") IS NOT DISTINCT FROM
    (OLD."accountId", OLD."ownerId", OLD."isActive", OLD."deletedAt")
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

ALTER TRIGGER reporting_contact_revision ON "Contact" RENAME TO reporting_contact_guarded_revision;
COMMIT;
