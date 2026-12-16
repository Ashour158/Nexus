-- Perform this check through the application connection, not the owner.
-- row_security_active also detects owner/superuser/BYPASSRLS mistakes.
DO $$
DECLARE
  target record;
  checked integer := 0;
BEGIN
  IF current_user <> 'nexus_app' THEN
    RAISE EXCEPTION 'Expected nexus_app, got %', current_user;
  END IF;
  FOR target IN
    SELECT c.oid, c.relname
    FROM pg_class c
    JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
      AND a.attname = 'tenantId' AND NOT a.attisdropped
  LOOP
    IF NOT row_security_active(target.oid) OR NOT EXISTS (
      SELECT 1 FROM pg_policy p
      WHERE p.polrelid = target.oid AND p.polname = 'tenant_isolation'
        AND p.polroles = ARRAY['nexus_app'::regrole::oid]
        AND p.polcmd = '*' AND p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'Missing active tenant read/write policy for %', target.relname;
    END IF;
    checked := checked + 1;
  END LOOP;
  IF checked = 0 THEN RAISE EXCEPTION 'No tenant tables checked'; END IF;
  RAISE NOTICE 'Verified active tenant policies on % tables', checked;
END $$;
