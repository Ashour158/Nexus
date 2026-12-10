-- Idempotent on purpose. 00000000000000_init already creates SsoConfiguration
-- and SsoConfiguration_tenantId_provider_key (it was regenerated after this
-- migration was written), so a fresh database failed here with 42P07 before any
-- later migration could run. Both statements are guarded now: a database that
-- already has the table and index is unaffected, and a fresh one ends up in the
-- same state either way.
-- CreateTable
CREATE TABLE IF NOT EXISTS "SsoConfiguration" (
    "tenantId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'saml',
    "entryPoint" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "certificate" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SsoConfiguration_pkey" PRIMARY KEY ("tenantId")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SsoConfiguration_tenantId_provider_key" ON "SsoConfiguration"("tenantId", "provider");
