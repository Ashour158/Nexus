CREATE TABLE "CrmImportChange" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "jobId" TEXT NOT NULL,
  "module" TEXT NOT NULL,
  "recordId" TEXT NOT NULL,
  "row" INTEGER NOT NULL,
  "actorId" TEXT NOT NULL,
  "before" JSONB NOT NULL,
  "revision" TEXT,
  "state" TEXT NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reversedAt" TIMESTAMP(3),
  UNIQUE ("tenantId", "jobId", "recordId"),
  UNIQUE ("id", "tenantId")
);
ALTER TABLE "CrmImportChange" ENABLE ROW LEVEL SECURITY;
DO $install$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='nexus_app') THEN
    CREATE POLICY tenant_isolation ON "CrmImportChange" TO nexus_app
      USING ("tenantId" = current_setting('app.current_tenant_id', true))
      WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
  END IF;
END
$install$;
