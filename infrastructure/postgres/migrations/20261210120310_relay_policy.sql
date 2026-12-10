-- ============================================================================
-- Relay cross-tenant access, variant 2: a role-scoped permissive policy
-- ============================================================================
--
-- For a cluster where BYPASSRLS cannot be granted (a managed cluster has no
-- superuser). The relay role stays NOBYPASSRLS, and each outbox table carries
-- one extra permissive policy that applies to nexus_relay only: every row
-- visible, every row writable, on that table. Permissive policies are OR'd, so
-- this widens the relay and nothing else; every other role still sees only its
-- tenant.
--
-- This is narrower than BYPASSRLS in the direction that matters: BYPASSRLS
-- would let the relay read every table in every database it connects to, while
-- this gives it the outbox tables and nothing else. The cost is one policy per
-- outbox table, installed here and checked by the gate.
--
-- A session marker was rejected for this job because any connection using the
-- application role could set it, so it protects nothing. A policy bound to a
-- role cannot be assumed by a connection that is not that role.
-- ============================================================================

DO $$
DECLARE
  has_outbox boolean;
  has_policy boolean;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_relay' AND rolbypassrls) THEN
    RAISE EXCEPTION 'nexus_relay has BYPASSRLS. Its cross-tenant access is meant to be this policy, which is narrower (the outbox tables, not every table it can reach) and needs no superuser: ALTER ROLE nexus_relay NOBYPASSRLS and re-run';
  END IF;

  has_outbox := to_regclass('public."OutboxMessage"') IS NOT NULL;
  IF NOT has_outbox THEN
    RAISE NOTICE 'no "OutboxMessage" table here; no relay policy installed';
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'OutboxMessage' AND policyname = 'nexus_relay_outbox'
  ) INTO has_policy;

  BEGIN
    IF has_policy THEN
      ALTER POLICY nexus_relay_outbox ON public."OutboxMessage" TO nexus_relay USING (true) WITH CHECK (true);
      RAISE NOTICE 'relay policy on "OutboxMessage" re-asserted';
    ELSE
      CREATE POLICY nexus_relay_outbox ON public."OutboxMessage"
        FOR ALL TO nexus_relay USING (true) WITH CHECK (true);
      RAISE NOTICE 'created relay policy on "OutboxMessage" (nexus_relay only)';
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    -- A policy on a table is created by that table's owner. An operator running
    -- this as a limited admin gets this instead of a bare SQLSTATE, because the
    -- consequence is not obvious from the error: without the policy the relay
    -- reads zero outbox rows and delivers nothing, with no error anywhere.
    RAISE EXCEPTION USING
      MESSAGE = format('cannot create the relay policy on "OutboxMessage" as %L: only the table owner can', current_user),
      HINT = 'Run scripts/db/apply-rls.sh as the role that owns the service tables (the migration runner), not as a limited admin.';
  END;
END $$;
