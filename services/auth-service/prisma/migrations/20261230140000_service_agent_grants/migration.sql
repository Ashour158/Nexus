CREATE TABLE "ServiceAgentGrant" (
  "id" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "userId" TEXT NOT NULL,
  "departmentId" TEXT NOT NULL, "deskTenantId" TEXT NOT NULL, "deskUserId" TEXT NOT NULL,
  "invitedBy" TEXT NOT NULL, "invitedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL, "acceptedAt" TIMESTAMP(3), "revokedAt" TIMESTAMP(3)
);
CREATE UNIQUE INDEX "ServiceAgentGrant_tenantId_userId_key" ON "ServiceAgentGrant" ("tenantId","userId");
CREATE UNIQUE INDEX "ServiceAgentGrant_tenantId_deskTenantId_deskUserId_key" ON "ServiceAgentGrant" ("tenantId","deskTenantId","deskUserId");
ALTER TABLE "ServiceAgentGrant" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ServiceAgentGrant"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id', true), ''));
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='nexus_app') THEN
    ALTER POLICY tenant_isolation ON "ServiceAgentGrant" TO nexus_app;
    GRANT SELECT, INSERT, UPDATE ON "ServiceAgentGrant" TO nexus_app;
  END IF;
END $$;
-- Returning to Service after transfer requires a fresh invitation.
CREATE FUNCTION retire_service_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "ServiceAgentGrant" SET "revokedAt"=CURRENT_TIMESTAMP
  WHERE "tenantId"=OLD."tenantId" AND "userId"=CASE WHEN TG_TABLE_NAME='User'
    THEN OLD.id ELSE to_jsonb(OLD)->>'userId' END AND "revokedAt" IS NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER retire_on_transfer AFTER UPDATE OF "departmentId" ON "UserProfile"
  FOR EACH ROW WHEN (OLD."departmentId" IS DISTINCT FROM NEW."departmentId") EXECUTE FUNCTION retire_service_grant();
CREATE TRIGGER retire_on_profile_delete AFTER DELETE ON "UserProfile"
  FOR EACH ROW EXECUTE FUNCTION retire_service_grant();
CREATE TRIGGER retire_on_exit AFTER UPDATE OF "email","isActive","emailVerified" ON "User"
  FOR EACH ROW WHEN (OLD."email" IS DISTINCT FROM NEW."email" OR NOT NEW."isActive" OR NOT NEW."emailVerified")
  EXECUTE FUNCTION retire_service_grant();
