-- A fresh auth database must enforce the tenant boundary before the shared
-- posture runs. Keep the narrower login and invitation policies intact.
-- Name each relation so a missing table fails the migration, not the proof.
DO $$
DECLARE
  relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'User', 'Invitation', 'GdprErasureRequest', 'SsoConfiguration', 'Role',
    'ApiKey', 'IpRestriction', 'AuditLog', 'OutboxMessage', 'UserProfile',
    'Company', 'Department', 'Level'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation_name);
    -- Existing deployments may already have the shared posture installed.
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', relation_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I TO nexus_app '
      'USING ("tenantId" = nexus_current_tenant()) '
      'WITH CHECK ("tenantId" = nexus_current_tenant())',
      relation_name
    );
  END LOOP;
END $$;
