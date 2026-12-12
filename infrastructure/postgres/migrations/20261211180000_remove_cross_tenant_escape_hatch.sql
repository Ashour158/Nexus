-- ============================================================================
-- Remove the cross-tenant escape hatch
-- ============================================================================
--
-- THE DECISION: removed, not narrowed.
--
-- WHAT IT WAS. Every policy this project's tenant isolation created read:
--
--   USING (nexus_cross_tenant() OR "tenantId" = nexus_current_tenant())
--   WITH CHECK (nexus_cross_tenant() OR "tenantId" = nexus_current_tenant())
--
-- so any statement inside a transaction that had run
--
--   SELECT set_config('app.cross_tenant', 'on', true)
--
-- read and wrote every tenant's rows, in every service, with no audit entry and
-- nothing distinguishing it from an ordinary request. The setting is available to
-- any connection that can run a statement: a policy keyed on a session marker
-- protects nothing against the code that sets the marker, and `app.cross_tenant`
-- is exactly as reachable from a compromised or careless query as
-- `app.current_tenant_id` is.
--
-- WHAT REPLACES IT, mechanism by mechanism:
--   * A read that genuinely must span tenants (the workspace picker): a
--     SECURITY DEFINER function for that one read, with a fixed search_path and
--     an explicit grant list. auth-service's public lookups are the pattern.
--   * The outbox relay: a permissive policy bound to a dedicated `nexus_relay`
--     role, NOBYPASSRLS, granted only on the outbox tables it reads. Role-bound
--     rather than flag-bound, because a role cannot be adopted by a statement.
--     (DigitalOcean's managed Postgres cannot grant BYPASSRLS at all, so a
--     role-bound policy is the mechanism that works everywhere.)
--   * Anything else: a role-bound policy or its own function. Never a flag.
--
-- WHAT THIS MIGRATION DOES: recreates the tenant half of every `tenant_isolation`
-- policy in this database, character for character, and drops the function.
-- Nothing else changes: no other policy, no table, no FORCE, no grant.
--
-- WHY RECREATE INSTEAD OF EDITING: these policies were created by
-- 20261210120000, which has already run everywhere. A migration's text cannot
-- change after it has run, so the removal is a new migration that supersedes it.
--
-- WHY THIS BLOCKS THE OTHER SERVICES, named rather than implied. Twelve sweep
-- sites still reach across tenants through the application-side flag
-- (runCrossTenant, in packages/service-utils/src/prisma-tenant.ts), and until
-- each has a database-level mechanism of its own - a role-bound policy or a
-- SECURITY DEFINER function - enforcing its database would empty the sweep
-- silently, because a query that matches nothing looks exactly like an empty
-- table:
--   activities   reminders.poller.ts            due activity reminders
--   billing      subscription.poller.ts         renewal and dunning
--   blueprint    sla-poller.ts                  SLA breach scan
--   cadence      queue.service.ts               due enrollments
--   comm         outbox.poller.ts               email outbox drain
--   comm         sequence.poller.ts             sequence-step advance
--   crm          stale-enrichment.poller.ts     stale accounts and contacts
--   crm          rotten-deals.poller.ts         rotten deals
--   crm          ai/scoring.poller.ts           AI re-scoring
--   integration  webhook-delivery.poller.ts     webhook queue drain
--   planning     forecast-snapshot.poller.ts    daily forecast snapshot
--   ticket       index.ts                       SLA breach scan
-- The inventory, with the mechanism each one needs, is
-- cross-tenant-escape-hatch-inventory.md.
--
-- IDEMPOTENT: the loop recreates whatever is there, and re-running it produces the
-- same definitions.
--
-- FAIL LOUD: after the recreate, any policy in any schema that still mentions the
-- function aborts this migration by name, and the DROP does not use CASCADE, so a
-- dependency that was not accounted for fails the migration instead of being
-- silently removed with it.
-- ============================================================================

DO $$
DECLARE
  target record;
  recreated int := 0;
BEGIN
  FOR target IN
    SELECT c.oid::regclass AS relation
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_policies p
        ON p.schemaname = n.nspname AND p.tablename = c.relname
     WHERE c.relkind = 'r'
       AND n.nspname = current_schema()
       AND p.policyname = 'tenant_isolation'
     GROUP BY 1
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', target.relation);
    -- TO nexus_app, and that clause is load-bearing in a way this migration learned
    -- the hard way. Without it the policy is granted to PUBLIC, which includes
    -- nexus_sweeper and every other role in the database: the opposite of the
    -- role-bound grant the sweeper's own migration insists on, and it silently undid
    -- 20261210120000's binding on every deploy because this migration runs last.
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s TO nexus_app '
      'USING ("tenantId" = nexus_current_tenant()) '
      'WITH CHECK ("tenantId" = nexus_current_tenant())',
      target.relation
    );
    recreated := recreated + 1;
  END LOOP;

  RAISE NOTICE 'cross-tenant escape hatch: % tenant_isolation policies recreated without the disjunct', recreated;
END $$;

-- Anything left that still reads the flag aborts this migration, by name.
DO $$
DECLARE
  leftover text;
BEGIN
  SELECT string_agg(format('%I.%I:%I', schemaname, tablename, policyname), ', ' ORDER BY 1)
    INTO leftover
    FROM pg_policies
   WHERE coalesce(qual, '') || coalesce(with_check, '') LIKE '%nexus_cross_tenant%';

  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'policies still read nexus_cross_tenant(): %', leftover;
  END IF;
END $$;

-- No CASCADE on purpose: a remaining dependency must fail this migration rather
-- than be dropped along with the function.
DROP FUNCTION IF EXISTS nexus_cross_tenant();
