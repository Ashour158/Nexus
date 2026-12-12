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
  new_qual text;
  new_check text;
  recreated int := 0;
  statement text;
BEGIN
  -- Rewrite the policies whose DEFINITION reads the flag, and only those.
  --
  -- This used to select every policy named tenant_isolation and rebuild it as
  -- `"tenantId" = nexus_current_tenant()`. That assumed every table with such a
  -- policy carries a tenantId column, and CadenceStep does not: #238 gave it a
  -- policy that matches through its parent request, and the rewrite died with
  -- 'column "tenantId" does not exist'. A child-table policy that already matches
  -- through its parent has nothing to tighten, so the selection is the thing that
  -- was wrong, not the tables it found.
  --
  -- Two symptoms, one defect, and this is the filter that names it: the policy's own
  -- expression is the only evidence that it ever had a hatch to remove.
  FOR target IN
    SELECT p.schemaname, p.tablename, p.policyname, p.cmd, p.permissive, p.qual, p.with_check
      FROM pg_policies p
     WHERE p.schemaname = current_schema()
       AND (coalesce(p.qual, '') || coalesce(p.with_check, '')) LIKE '%nexus_cross_tenant%'
  LOOP
    -- Remove the disjunct and keep whatever else the policy said. Both orders are
    -- possible in a catalog expression: `nexus_cross_tenant() OR <rest>` and
    -- `<rest> OR nexus_cross_tenant()`. The parentheses the planner added are
    -- harmless once the call is gone.
    new_qual := regexp_replace(coalesce(target.qual, ''), 'nexus_cross_tenant\(\)\s+OR\s+', '', 'g');
    new_check := regexp_replace(coalesce(target.with_check, ''), 'nexus_cross_tenant\(\)\s+OR\s+', '', 'g');
    new_qual := regexp_replace(new_qual, '\s+OR\s+nexus_cross_tenant\(\)', '', 'g');
    new_check := regexp_replace(new_check, '\s+OR\s+nexus_cross_tenant\(\)', '', 'g');

    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', target.policyname, target.schemaname, target.tablename);

    -- TO nexus_app, and that clause is load-bearing in a way this migration learned
    -- the hard way: without it the policy is granted to PUBLIC, which includes
    -- nexus_sweeper and every other role in the database - the opposite of the
    -- role-bound grant the sweeper's own migration insists on, and it silently undid
    -- 20261210120000's binding on every deploy because this migration runs last.
    statement := format('CREATE POLICY %I ON %I.%I AS %s FOR %s TO nexus_app',
      target.policyname, target.schemaname, target.tablename, target.permissive, target.cmd);
    IF new_qual <> '' THEN
      statement := statement || format(' USING (%s)', new_qual);
    END IF;
    -- A SELECT policy cannot carry WITH CHECK; a policy that had none keeps none.
    IF new_check <> '' AND target.cmd <> 'SELECT' THEN
      statement := statement || format(' WITH CHECK (%s)', new_check);
    END IF;
    EXECUTE statement;

    -- Every policy this loop rewrites is bound to nexus_app, checked here rather than
    -- assumed from the statement it just ran.
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname = target.schemaname AND tablename = target.tablename
         AND policyname = target.policyname AND 'nexus_app' = ANY(roles)
    ) OR EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname = target.schemaname AND tablename = target.tablename
         AND policyname = target.policyname AND 'public' = ANY(roles)
    ) THEN
      RAISE EXCEPTION 'rewritten policy %.%.% is not bound to nexus_app alone',
        target.schemaname, target.tablename, target.policyname;
    END IF;
    recreated := recreated + 1;
  END LOOP;

  RAISE NOTICE 'cross-tenant escape hatch: % polic(ies) rewritten without the disjunct, bound TO nexus_app', recreated;
END $$;

-- The child-table policies, which this migration does not rewrite and must not.
--
-- Five tables across three databases carry a policy NAMED tenant_isolation that was
-- written by a service migration and granted to PUBLIC because it had no TO clause:
-- cadence's CadenceStep and StepExecution, document's DocumentPermission and
-- DocumentVersion, planning's ForecastReview. None of them reads the flag, so the
-- loop above correctly leaves them alone - and they are still granted to every role
-- in the database, which is the same defect one table over.
--
-- ALTER POLICY, not DROP/CREATE: it changes the roles and leaves the predicate
-- exactly as the service wrote it. Those predicates are parent-subquery form, for
-- example CadenceStep:
--
--   EXISTS (SELECT 1 FROM "CadenceTemplate" p WHERE p.id = "CadenceStep"."cadenceId"
--             AND p."tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
--
-- and rewriting them into a flat tenantId comparison would fail on a table that has
-- no tenantId column - which is what started this.
DO $$
DECLARE
  target record;
  rebound int := 0;
BEGIN
  FOR target IN
    SELECT p.schemaname, p.tablename, p.policyname
      FROM pg_policies p
     WHERE p.schemaname = current_schema()
       AND p.policyname = 'tenant_isolation'
       AND ('public' = ANY(p.roles) OR NOT ('nexus_app' = ANY(p.roles)))
  LOOP
    EXECUTE format('ALTER POLICY %I ON %I.%I TO nexus_app',
      target.policyname, target.schemaname, target.tablename);
    rebound := rebound + 1;
  END LOOP;
  RAISE NOTICE 'cross-tenant escape hatch: % child-table polic(ies) rebound TO nexus_app, predicate untouched', rebound;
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

-- The end state, asserted after everything above rather than trusted to it. Two
-- things can go wrong here and both did, on separate days: a rewrite that leaves the
-- flag in place, and a rewrite that drops the role binding. This is the read that
-- catches either, and it runs last.
DO $$
DECLARE
  unbound text;
  public_bound text;
BEGIN
  SELECT string_agg(format('%I.%I:%I', schemaname, tablename, policyname), ', ' ORDER BY 1)
    INTO unbound
    FROM pg_policies
   WHERE schemaname = current_schema()
     AND policyname = 'tenant_isolation'
     AND NOT ('nexus_app' = ANY(roles));
  IF unbound IS NOT NULL THEN
    RAISE EXCEPTION 'tenant_isolation policies not granted to nexus_app: %', unbound;
  END IF;

  -- Scoped to tenant_isolation, which is the policy this migration owns. auth-service
  -- grants several policies to PUBLIC on purpose - the login, slug and reset-token
  -- lookups have to work before a tenant is known - and a schema-wide PUBLIC check
  -- would fail the auth database for being correct.
  SELECT string_agg(format('%I.%I:%I', schemaname, tablename, policyname), ', ' ORDER BY 1)
    INTO public_bound
    FROM pg_policies
   WHERE schemaname = current_schema()
     AND policyname = 'tenant_isolation'
     AND 'public' = ANY(roles);
  IF public_bound IS NOT NULL THEN
    RAISE EXCEPTION 'policies granted to PUBLIC, which reaches every role in the database: %', public_bound;
  END IF;
END $$;

-- No CASCADE on purpose: a remaining dependency must fail this migration rather
-- than be dropped along with the function.
DROP FUNCTION IF EXISTS nexus_cross_tenant();
