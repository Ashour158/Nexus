-- A fresh auth database must enforce the tenant boundary before the shared
-- posture runs. Keep the narrower login and invitation policies intact.
-- Name each relation so a missing table fails the migration, not the proof.
--
-- Uses `NULLIF(current_setting('app.current_tenant_id', true), '')` directly
-- (matching 20261211170000_auth_child_table_policies) so `prisma migrate deploy`
-- succeeds on a fresh empty database before `20261210110000_tenant_functions.sql`
-- has been applied, and binds TO nexus_app when that role exists (or PUBLIC on
-- shadow replay DBs that have no application role yet).
DO $$
DECLARE
  relation_name text;
  policy_target text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
    policy_target := 'TO nexus_app';
  ELSE
    policy_target := 'TO PUBLIC';
  END IF;

  FOREACH relation_name IN ARRAY ARRAY[
    'User', 'Invitation', 'GdprErasureRequest', 'SsoConfiguration', 'Role',
    'ApiKey', 'IpRestriction', 'AuditLog', 'OutboxMessage', 'UserProfile',
    'Company', 'Department', 'Level'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation_name);
    -- Existing deployments may already have the shared posture installed.
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', relation_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I %s '
      'USING ("tenantId" = NULLIF(current_setting(''app.current_tenant_id'', true), '''')) '
      'WITH CHECK ("tenantId" = NULLIF(current_setting(''app.current_tenant_id'', true), ''''))',
      relation_name,
      policy_target
    );
  END LOOP;
END $$;
