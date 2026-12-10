-- ============================================================================
-- The child tables inherit their tenant from their parent
-- ============================================================================
--
-- WHY: four tables in this schema carry no tenantId column - ContactAddress,
-- ContactEmail (both through contactId), EmailMessage (through threadId) and
-- DuplicateRecord (through groupId). The catalog-derived loop in
-- 20261210120000_tenant_isolation_rls.sql makes a policy for every table that
-- HAS a tenantId column, so these four were not skipped politely: nothing was
-- done to them at all, and row level security was never enabled on them. As the
-- non-owner application role with tenant-a bound, a tenant-b ContactEmail row
-- was readable - measured, not inferred:
--
--   SELECT count(*) FROM "Contact"      -> 0     (the policy works)
--   SELECT count(*) FROM "ContactEmail" -> 1     (tenant B's row, address included)
--
-- No route reaches these tables directly today; they are read as nested
-- relations under a parent the policy already admitted, so this is a hole in
-- the floor rather than in a wall. The database is the thing that is supposed to
-- stop a direct read, and it did not.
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
      ('ContactAddress',  'contactId', 'Contact'),
      ('ContactEmail',    'contactId', 'Contact'),
      ('EmailMessage',    'threadId',  'EmailThread'),
      ('DuplicateRecord', 'groupId',   'DuplicateGroup')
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
