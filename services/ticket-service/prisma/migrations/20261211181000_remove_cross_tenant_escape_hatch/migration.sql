-- ============================================================================
-- Remove the cross-tenant escape hatch from this service's own policies
-- ============================================================================
--
-- 20261211090000_service_depth created the four policies below with the
-- disjunct `nexus_cross_tenant() OR`, and defined the function here because a
-- service migration cannot assume an infrastructure migration has run first.
-- That migration has already run in every environment, so its text cannot
-- change: this one supersedes it, exactly as
-- infrastructure/postgres/migrations/20261211180000 does for the derived ones.
--
-- THE DECISION: removed, not narrowed. A policy keyed on a session marker
-- protects nothing against the code that sets the marker.
--
-- WHAT REPLACES IT, for this service: a role-bound policy, or a SECURITY DEFINER
-- function for a read that genuinely must span tenants. The SLA breach scan in
-- src/index.ts is one of the twelve sweeps that still needs one before this
-- database is enforced; see cross-tenant-escape-hatch-inventory.md.
--
-- WHAT THIS CHANGES: the tenant half of each policy, character for character.
-- Nothing else: no other policy, no table, no FORCE, no grant.
--
-- IDEMPOTENT, AND IT FAILS LOUD: any policy still mentioning the function aborts
-- this migration by name, and the DROP does not use CASCADE.
-- ============================================================================

DO $$
DECLARE
  target text;
  recreated int := 0;
BEGIN
  FOREACH target IN ARRAY ARRAY['SupportQueue', 'RoutingRule', 'CsatSurvey', 'TicketArticle']
  LOOP
    IF EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = current_schema()
        AND tablename = target
        AND policyname = 'tenant_isolation'
    ) THEN
      EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', target);
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON %I '
        'USING ("tenantId" = nexus_current_tenant()) '
        'WITH CHECK ("tenantId" = nexus_current_tenant())',
        target
      );
      recreated := recreated + 1;
    END IF;
  END LOOP;

  RAISE NOTICE 'cross-tenant escape hatch: % policies recreated without the disjunct', recreated;
END $$;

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

DROP FUNCTION IF EXISTS nexus_cross_tenant();
