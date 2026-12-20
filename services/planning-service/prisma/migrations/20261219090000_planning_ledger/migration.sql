CREATE TABLE "ForecastFreeze" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "period" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ledger" JSONB NOT NULL,
  UNIQUE ("tenantId", "period"), UNIQUE ("id", "tenantId")
);
CREATE TABLE "QuotaChange" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "quotaId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "before" JSONB,
  "after" JSONB,
  UNIQUE ("id", "tenantId")
);
CREATE INDEX "QuotaChange_tenantId_quotaId_createdAt_idx" ON "QuotaChange" ("tenantId", "quotaId", "createdAt");
ALTER TABLE "ForecastFreeze" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "QuotaChange" ENABLE ROW LEVEL SECURITY;
-- The application role is provisioned before deploy. An empty schema used by
-- migration tools without this role must remain closed to all non-owner roles.
DO $install$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
    CREATE POLICY tenant_isolation ON "ForecastFreeze" TO nexus_app
      USING ("tenantId" = current_setting('app.current_tenant_id', true))
      WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
    CREATE POLICY tenant_isolation ON "QuotaChange" TO nexus_app
      USING ("tenantId" = current_setting('app.current_tenant_id', true))
      WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
  END IF;
END
$install$;
