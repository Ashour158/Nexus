-- ============================================================================
-- The relay role: the one identity that reads across tenants
-- ============================================================================
--
-- outbox-relay drains the OutboxMessage table of every service database as one
-- process with no tenant in scope: it reads and updates rows belonging to every
-- tenant. Row-level security is evaluated for every role except a SUPERUSER, a
-- BYPASSRLS role and the table owner. The relay used to share nexus_app, a
-- non-owner role with no bypass, so the moment a database reached posture
-- policies its poll returned zero rows and it delivered nothing, with no error.
-- A silent stall in the one process every event depends on.
--
-- So the relay gets an identity of its own: nexus_relay, owning nothing, with
-- privileges on the outbox tables and nothing else, and NOBYPASSRLS. It reads
-- across tenants through one permissive policy per outbox table, bound to that
-- role and to nothing else (20261210120310_relay_policy.sql). A policy bound to
-- a role cannot be assumed by a connection that is not that role, which is why
-- the session-marker design was rejected; and unlike BYPASSRLS it gives away
-- the outbox tables rather than every table in every database the relay can
-- reach. It also needs no superuser, so one mechanism works on a managed
-- cluster and on a self-managed one alike.
--
-- The checks below fail if the role is widened in any other way: it must own
-- nothing, and it must hold privileges on no table other than the outbox.
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_relay') THEN
    CREATE ROLE nexus_relay LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
    RAISE NOTICE 'created role nexus_relay (owns nothing; cross-tenant access is applied by the next migration)';
  ELSE
    -- Re-assert on every run: a role widened by hand is a hole, and this
    -- migration is the record of what it must be.
    ALTER ROLE nexus_relay NOSUPERUSER NOCREATEDB NOCREATEROLE;
    RAISE NOTICE 'role nexus_relay already exists; attributes re-asserted';
  END IF;
END $$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO nexus_relay', current_database());
END $$;

GRANT USAGE ON SCHEMA public TO nexus_relay;

-- The relay's whole surface in this database: read the outbox, mark it sent.
DO $$
DECLARE
  has_outbox boolean;
BEGIN
  has_outbox := to_regclass('public."OutboxMessage"') IS NOT NULL;
  IF has_outbox THEN
    EXECUTE 'GRANT SELECT, UPDATE ON TABLE public."OutboxMessage" TO nexus_relay';
    RAISE NOTICE 'granted SELECT, UPDATE on "OutboxMessage" to nexus_relay';
  ELSE
    -- Not an error: a database the relay does not drain has no outbox table.
    -- The gate fails for a database that HAS one and no grant, which is the
    -- case that would stall delivery.
    RAISE NOTICE 'no "OutboxMessage" table here; nexus_relay granted CONNECT and USAGE only';
  END IF;
END $$;

-- No ALTER DEFAULT PRIVILEGES for this role on purpose: a default grant would
-- hand it every table a later migration creates, which is the opposite of the
-- one-table promise. A new outbox table is granted by re-running this file,
-- and the gate fails until it is.

DO $$
DECLARE
  is_super boolean;
  owns int;
  stray text;
BEGIN
  SELECT rolsuper INTO is_super FROM pg_roles WHERE rolname = 'nexus_relay';
  IF is_super IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'nexus_relay must not be SUPERUSER (found: %)', coalesce(is_super::text, 'missing');
  END IF;
  SELECT count(*) INTO owns
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = 'nexus_relay');
  IF owns > 0 THEN
    RAISE EXCEPTION 'nexus_relay owns % table(s); it must own nothing', owns;
  END IF;
  SELECT string_agg(DISTINCT g.table_name, ', ' ORDER BY g.table_name) INTO stray
  FROM information_schema.role_table_grants g
  WHERE g.grantee = 'nexus_relay' AND g.table_schema = 'public'
    AND g.table_name <> 'OutboxMessage';
  IF stray IS NOT NULL THEN
    RAISE EXCEPTION 'nexus_relay holds privileges on tables that are not the outbox: %', stray;
  END IF;
  RAISE NOTICE 'relay role ready: nexus_relay is NOSUPERUSER, owns nothing, and holds privileges on "OutboxMessage" only';
END $$;
