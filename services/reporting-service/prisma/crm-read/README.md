# CRM read replica for sales reporting

`services/reporting-service/src/lib/crm-read` computes the sales reports with SQL
over the CRM domain tables (`Deal`, `Stage`, `Pipeline`, `Activity`, `User`).

Those tables live in the CRM database, so the reporting service reads them from a
**read replica**, configured by `CRM_REPORTING_DATABASE_URL`. Point that at a
read-only replica with a read-only role; the pool sets a statement timeout
(`CRM_REPORTING_STATEMENT_TIMEOUT_MS`, default 15s) and no code path writes.

Why not call CRM's HTTP API: the internal reporting endpoint returns at most
5,000 deal rows per request, so the old path summed a truncated page in Node and
returned a plausible wrong number for any tenant with real volume. Aggregates
have to run in the database.

## Indexes

`indexes.sql` is the DDL for the five indexes these queries need, with pinned
names. The same names are declared in Prisma with `map:` so the schema drift gate
sees them and `prisma migrate` does not rename them. See the header of that file
for the exact `@@index` lines.
