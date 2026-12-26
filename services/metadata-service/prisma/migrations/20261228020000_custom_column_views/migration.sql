CREATE TABLE "CustomColumnView" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "moduleId" TEXT NOT NULL,
  "scope" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "fieldIds" TEXT[] NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "updatedBy" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CustomColumnView_moduleId_tenantId_fkey" FOREIGN KEY ("moduleId","tenantId")
    REFERENCES "CustomModule" ("id","tenantId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CustomColumnView_tenantId_moduleId_scope_name_key"
  ON "CustomColumnView" ("tenantId","moduleId","scope","name");
CREATE UNIQUE INDEX "CustomColumnView_id_tenantId_key" ON "CustomColumnView" ("id","tenantId");
ALTER TABLE "CustomColumnView" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "CustomColumnView"
  USING ("tenantId" = current_setting('app.current_tenant_id', true))
  WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
