-- ============================================================================
-- Non-owner application role
-- ============================================================================
--
-- RLS is evaluated for every role EXCEPT:
--   * a SUPERUSER, and
--   * a role with BYPASSRLS, and
--   * the table OWNER, unless the table is FORCE'd.
--
-- The stock postgres image creates POSTGRES_USER (`nexus`) as a SUPERUSER, and
-- Prisma migrations create tables as that role. So while the application
-- connects as `nexus`, row-level security can never apply to it: enabling and
-- even FORCE'ing RLS would still let it read every tenant.
--
-- `nexus_app` owns nothing and has no bypass. It gets plain DML on the public
-- schema, so every statement it issues is subject to the policies in
-- 20261210120000_tenant_isolation_rls.sql.
--
-- ROLLOUT (this is the part that needs a coordinated deploy, see
-- docs/security/TENANT-ISOLATION.md):
--   1. run this migration (role exists, owns nothing),
--   2. set the role password out of band (scripts/db/apply-rls.sh does it),
--   3. point DATABASE_URL at nexus_app for the services that set the tenant
--      session setting,
--   4. re-run the RLS migration with nexus.force_rls=on.
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
    CREATE ROLE nexus_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
    RAISE NOTICE 'created role nexus_app (NOSUPERUSER NOBYPASSRLS)';
  ELSE
    -- Re-assert the attributes on every run: a role that was widened by hand is
    -- a hole, and this migration is the record of what it must be.
    ALTER ROLE nexus_app NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    RAISE NOTICE 'role nexus_app already exists; attributes re-asserted';
  END IF;
END $$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO nexus_app', current_database());
END $$;

GRANT USAGE ON SCHEMA public TO nexus_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO nexus_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO nexus_app;

-- Tables created by later migrations are owned by `nexus`; default privileges
-- keep nexus_app usable without a follow-up grant.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO nexus_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO nexus_app;

-- Functions, both orders. A service migration that creates a function can run
-- before this file (fresh database: service schemas first) or after it (a deploy
-- that adds the migration later). The two statements below cover the two cases
-- between them, so neither order leaves the application role unable to call a
-- function it is expected to call:
--   * the default privilege covers functions created AFTER this file, including
--     the moment they are created, which is the case a REVOKE FROM PUBLIC in the
--     creating migration cannot undo (it does not touch a named grantee);
--   * the blanket grant covers functions that already exist, and is idempotent.
-- This exists because a SECURITY DEFINER tenant-list function revoked from PUBLIC
-- was granted only by its own migration's loop, which can find no role to grant to
-- when the role does not exist yet. The result was a function nobody could call,
-- failing at runtime with 42501 rather than at deploy time.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO nexus_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO nexus_app;

DO $$
DECLARE
  is_super boolean;
  bypasses boolean;
  owned int;
BEGIN
  SELECT rolsuper, rolbypassrls INTO is_super, bypasses FROM pg_roles WHERE rolname = 'nexus_app';
  IF is_super OR bypasses THEN
    RAISE EXCEPTION 'nexus_app must not be SUPERUSER or BYPASSRLS (super=%, bypassrls=%)', is_super, bypasses;
  END IF;
  SELECT count(*) INTO owned
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = 'nexus_app');
  IF owned > 0 THEN
    RAISE EXCEPTION 'nexus_app owns % table(s); it must own none or RLS cannot apply', owned;
  END IF;
  RAISE NOTICE 'app role ready: nexus_app is NOSUPERUSER NOBYPASSRLS and owns nothing';
END $$;
