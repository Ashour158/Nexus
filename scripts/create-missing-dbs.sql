-- scripts/create-missing-dbs.sql
-- Provision any per-service database that is missing from an already-existing
-- Postgres volume. init.sql only runs on a brand-new volume, so a volume created
-- before a service was added never gets that service's database.
--
-- Safe to run any number of times: every statement is conditional.
--
-- Usage:
--   docker compose exec -T postgres psql -U nexus -f /dev/stdin < scripts/create-missing-dbs.sql
--
-- scripts/prod/migrate.sh --create-missing-dbs derives the list from the compose
-- file instead of this one, and is what the deploy uses. Keep this file as the
-- manual fallback.

\set ON_ERROR_STOP on

-- The list is the set of databases the stack actually migrates into. Six names
-- were here that nothing migrates into, and each one cost something:
--
--   nexus_notifications  a plural typo of nexus_notification. The stack connects
--                        to the singular; this one was created empty on every
--                        fresh volume and never used.
--   nexus_deals          deals-service was decommissioned and merged into
--   nexus_leads          crm-service, and leads are crm rows. Both databases
--   nexus_quotes         were left behind empty; quotes live in finance.
--   nexus_accounts       created for services that no longer exist. The outbox
--   nexus_contacts       relay stopped polling them (its service list has no
--                        accounts or contacts entry), but compose still handed
--                        it both URLs, so a posture run over the compose URLs
--                        reached two databases with no tenant tables in them and
--                        apply-rls refuses that by design ("no tenant-scoped
--                        tables found in public schema"). Those two URLs are gone
--                        from the relay's environment in this change.
--   nexus_analytics      the ClickHouse database name (CLICKHOUSE_DB), not a
--                        Postgres one. Postgres happened to have an empty
--                        database of the same name, which made the relay poll a
--                        table nothing ever created.
--
-- A database that no service migrates into is not free: a fleet-wide posture run
-- visits every database a compose URL names, and an empty one is a failure, not
-- a no-op. Add a name here only when a service has a prisma/schema.prisma that
-- migrates into it.
SELECT format('CREATE DATABASE %I', d)
FROM unnest(ARRAY[
  'nexus_auth','nexus_crm','nexus_finance','nexus_notification',
  'nexus_comm','nexus_storage','nexus_workflow','nexus_billing','nexus_integration',
  'nexus_blueprint','nexus_approval','nexus_cadence','nexus_territory','nexus_planning',
  'nexus_reporting','nexus_portal','nexus_knowledge','nexus_incentive','nexus_data',
  'nexus_chatbot','nexus_document','nexus_email_sync','nexus_audit','nexus_metadata',
  'nexus_activities','nexus_notes','nexus_ticket','nexus_campaign','nexus_search'
]) AS d
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = d)
ORDER BY d
\gexec

-- Extensions and grants for every service database, including ones created above.
SELECT format('GRANT ALL PRIVILEGES ON DATABASE %I TO nexus', datname)
FROM pg_database
WHERE datname LIKE 'nexus\_%' AND datname <> 'nexus'
\gexec

-- Extensions live inside each database, so they cannot be created by a
-- generated statement from here. init.sql creates them for a new volume; for an
-- existing volume, run this once per database that needs it:
--   for db in $(psql -Atc "select datname from pg_database where datname like 'nexus\_%'"); do
--     psql -d "$db" -c 'CREATE EXTENSION IF NOT EXISTS "uuid-ossp"'
--   done
