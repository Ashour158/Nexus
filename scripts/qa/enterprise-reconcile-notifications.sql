-- Read-only destination check for the 25,000 synthetic opportunity reminders.
-- Check individual recipients. Aggregate counts alone can hide a missing record.
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '90s';
WITH expected AS (
  SELECT 'c449d' || lpad(i::text,20,'0') AS deal,
         'c449u' || lpad((1+(i-1)%500)::text,20,'0') AS seller,
         'c449t' || lpad((2-i%2)::text,20,'0') AS tenant
  FROM generate_series(1,25000) AS i
), delivered AS (
  SELECT "tenantId", "sourceId", "userId" FROM "ReminderSchedule"
  WHERE source='Deal' AND "sourceId" ~ '^c449d[0-9]{20}$'
), matches AS (
  SELECT count(*) AS rows, count(DISTINCT deal) AS unique_deals
  FROM expected e JOIN delivered d ON d."sourceId"=e.deal AND d."tenantId"=e.tenant AND d."userId"=e.seller
)
SELECT *, rows=25000 AND unique_deals=25000 AND (SELECT count(*) FROM delivered)=25000 AS passed
FROM matches
\gset
\echo matching_rows :rows unique_deals :unique_deals
COMMIT;
\if :passed
  \echo PASS reminder recipient reconciliation
\else
  \echo FAIL reminder recipient reconciliation
  DO $$ BEGIN RAISE EXCEPTION 'Failed notifications reconciliation'; END $$;
\endif
