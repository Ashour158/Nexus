-- ============================================================================
-- EmailMessage inherits its tenant from its thread
-- ============================================================================
--
-- WHY: "EmailMessage" carries no tenantId column - it hangs off "EmailThread"
-- through threadId. The catalog-derived loop in
-- 20261210120000_tenant_isolation_rls.sql only covers tables that HAVE a
-- tenantId column, so this one was not skipped politely: nothing was done to it
-- and row level security was never enabled. The Prisma extension's skipModels
-- held it for the same reason, so the extension was the only thing between a
-- resolver and another tenant's email bodies.
--
-- HOW: the tenant is derived through the parent rather than copied onto the
-- child, so a child row is visible exactly when its parent is. This grants
-- nothing the parent policy did not already grant.
--
-- FOR ALL with WITH CHECK: a SELECT-only policy would deny every insert, and the
-- check stops a message being written into another tenant's thread.
--
-- FAIL CLOSED: with no tenant bound the parent's policy admits nothing.
--
-- Idempotent: safe to re-run.
-- ============================================================================

DO $$
DECLARE
  child_has_rls boolean;
BEGIN
  SELECT relrowsecurity INTO child_has_rls
    FROM pg_class
   WHERE relname = 'EmailMessage' AND relnamespace = 'public'::regnamespace;
  IF child_has_rls IS NULL THEN
    RAISE EXCEPTION 'EmailMessage does not exist; the datamodel and this migration disagree';
  END IF;

  EXECUTE 'ALTER TABLE "EmailMessage" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS tenant_isolation_via_parent ON "EmailMessage"';
  EXECUTE 'CREATE POLICY tenant_isolation_via_parent ON "EmailMessage" FOR ALL '
       || 'USING (EXISTS (SELECT 1 FROM "EmailThread" p WHERE p.id = "EmailMessage"."threadId")) '
       || 'WITH CHECK (EXISTS (SELECT 1 FROM "EmailThread" p WHERE p.id = "EmailMessage"."threadId"))';
  RAISE NOTICE 'EmailMessage inherits its tenant through EmailThread(threadId)';
END $$;
