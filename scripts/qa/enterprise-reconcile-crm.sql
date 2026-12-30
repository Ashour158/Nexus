-- For scripts/qa/enterprise-capacity.cjs only. Read-only and aggregate-only.
-- Run against the isolated CRM database after restoring all 500 descriptions.
-- A missing row, uncommitted edit or a duplicate event must fail the drill.
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '90s';
WITH expected AS (
  SELECT 'c449a' || lpad(i::text,20,'0') AS account,
         'c449u' || lpad(i::text,20,'0') AS seller,
         'c449t' || lpad((2-i%2)::text,20,'0') AS tenant
  FROM generate_series(1,500) AS i
), pairs AS (
  SELECT e.account,
         count(*) AS events,
         count(*) FILTER (WHERE o.status='SENT') AS published,
         count(*) FILTER (WHERE o.payload->>'description' LIKE 'Isolated verification %') AS edits,
         count(*) FILTER (WHERE o.payload ? 'description' AND o.payload->>'description' IS NULL) AS restores
  FROM expected e
  JOIN "OutboxMessage" o ON o."aggregateId" = e.account AND o."tenantId" = e.tenant
  WHERE o.topic = 'nexus.crm.accounts' AND o.payload->>'id' = e.account
    AND o.payload->>'ownerId' = e.seller AND o.payload->>'tenantId' = e.tenant
  GROUP BY e.account
), matched AS (
  SELECT count(*) AS restored,
         count(*) FILTER (WHERE p.events=2 AND p.edits=1 AND p.restores=1) AS pairs,
         count(*) FILTER (WHERE p.published=2) AS published_pairs
  FROM expected e
  JOIN "Account" a ON a.id=e.account AND a."tenantId"=e.tenant AND a."ownerId"=e.seller
  LEFT JOIN pairs p ON p.account=e.account
  WHERE a.description IS NULL AND a."deletedAt" IS NULL
), totals AS (
  SELECT
    (SELECT count(*) FROM "Account" WHERE id ~ '^c449a[0-9]{20}$') AS accounts,
    (SELECT count(*) FROM "Activity" WHERE id ~ '^c449v[0-9]{20}$') AS activities,
    (SELECT count(*) FROM "Deal" WHERE id ~ '^c449d[0-9]{20}$') AS deals,
    count(*) FILTER (WHERE topic='nexus.crm.accounts') AS account_events,
    count(*) FILTER (WHERE topic='nexus.platform.notifications') AS reminders,
    count(*) FILTER (WHERE status IS DISTINCT FROM 'SENT') AS outstanding
  FROM "OutboxMessage" WHERE "tenantId" IN (SELECT tenant FROM expected)
)
SELECT *, accounts=100000 AND activities=1000000 AND deals=25000
  AND account_events=1000 AND reminders=25000 AND outstanding=0
  AND restored=500 AND pairs=500 AND published_pairs=500 AS passed
FROM totals CROSS JOIN matched
\gset
\echo accounts :accounts activities :activities deals :deals restored :restored edit_restore_pairs :pairs published_pairs :published_pairs
\echo account_events :account_events reminder_events :reminders outstanding :outstanding
COMMIT;
\if :passed
  \echo PASS CRM database reconciliation
\else
  \echo FAIL CRM database reconciliation
  DO $$ BEGIN RAISE EXCEPTION 'Failed crm reconciliation'; END $$;
\endif
