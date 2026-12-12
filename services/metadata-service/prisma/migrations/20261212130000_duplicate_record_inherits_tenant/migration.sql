-- ============================================================================
-- DuplicateRecord inherits its tenant from its parent
-- ============================================================================
--
-- WHY: one table in this schema carries no tenantId column: DuplicateRecord,
-- which belongs to a DuplicateGroup through groupId. The catalog-derived loop in
-- 20261210120000_tenant_isolation_rls.sql makes a policy for every table that
-- HAS a tenantId column, so this one was not skipped politely: nothing was done
-- to it at all, and row level security was never enabled on it. The same table
-- in crm-service was measured readable across tenants with tenant-a bound before
-- 20261211170000_child_tables_inherit_tenant fixed it there:
--
--   SELECT count(*) FROM "DuplicateGroup"  -> 0   (the policy works)
--   SELECT count(*) FROM "DuplicateRecord" -> 1   (tenant B's row, snapshot included)
--
-- The extension skipped this table so it could be queried at all (it has no
-- tenantId column to filter on), and after the conversion to the tenant-scoped
-- client there is nothing injecting a filter, so the database is the only thing
-- left to scope it. Without a policy under RLS the table reads as empty rather
-- than as everything, which is a silent empty duplicate list rather than a
-- visible leak - both wrong, and the second harder to notice.
--
-- HOW, and why not a tenantId column: a child row belongs to a parent, and
-- copying the tenant onto the child invites drift the moment a parent moves or
-- a backfill half-completes. So the policy derives the tenant through the
-- parent instead: the row is visible when a parent row with the same id is
-- visible, and the parent's own policy is what decides that (tenant match, or
-- nexus_cross_tenant() for a declared cross-tenant session). This grants
-- nothing the parent policy did not already grant.
--
-- FOR ALL, not just SELECT: enabling RLS with only a SELECT policy would deny
-- every INSERT, UPDATE and DELETE on these tables to the application role, so
-- creating a contact with an email would start failing. WITH CHECK carries the
-- same condition, so a row cannot be written into another tenant's parent
-- either.
--
-- FAIL CLOSED: with no tenant bound, the parent's policy admits nothing, the
-- EXISTS is false, and the child admits nothing. There is no setting to forget
-- here, which is the point of deriving rather than binding.
--
-- Idempotent: safe to re-run.
-- ============================================================================

DO $$
DECLARE
  spec record;
  child_has_rls boolean;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('DuplicateRecord', 'groupId', 'DuplicateGroup')
    ) AS t(child, fk, parent)
  LOOP
    SELECT relrowsecurity INTO child_has_rls
      FROM pg_class
     WHERE relname = spec.child AND relnamespace = 'public'::regnamespace;
    IF child_has_rls IS NULL THEN
      RAISE EXCEPTION 'child table % does not exist; the datamodel and this migration disagree', spec.child;
    END IF;

    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', spec.child);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_via_parent ON %I', spec.child);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_via_parent ON %I FOR ALL '
      'USING (EXISTS (SELECT 1 FROM %I p WHERE p.id = %I.%I)) '
      'WITH CHECK (EXISTS (SELECT 1 FROM %I p WHERE p.id = %I.%I))',
      spec.child,
      spec.parent, spec.child, spec.fk,
      spec.parent, spec.child, spec.fk
    );
    RAISE NOTICE 'child table % inherits its tenant through %(%)', spec.child, spec.parent, spec.fk;
  END LOOP;
END $$;
