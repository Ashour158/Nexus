CREATE TABLE "PublicOAuthClient" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "secretHash" TEXT NOT NULL,
  "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "grantTypes" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "redirectUris" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "createdBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revokedAt" TIMESTAMP(3),
  CONSTRAINT "PublicOAuthClient_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PublicOAuthClient_secretHash_key" ON "PublicOAuthClient"("secretHash");
CREATE UNIQUE INDEX "PublicOAuthClient_id_tenantId_key" ON "PublicOAuthClient"("id","tenantId");
CREATE INDEX "PublicOAuthClient_tenantId_revokedAt_idx" ON "PublicOAuthClient"("tenantId","revokedAt");

CREATE TABLE "PublicAuthorizationCode" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "codeHash" TEXT NOT NULL,
  "challenge" TEXT NOT NULL,
  "redirectUri" TEXT NOT NULL,
  "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "authorizedBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  CONSTRAINT "PublicAuthorizationCode_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PublicAuthorizationCode_codeHash_key" ON "PublicAuthorizationCode"("codeHash");
CREATE UNIQUE INDEX "PublicAuthorizationCode_id_tenantId_key" ON "PublicAuthorizationCode"("id","tenantId");
CREATE INDEX "PublicAuthorizationCode_tenantId_clientId_expiresAt_idx" ON "PublicAuthorizationCode"("tenantId","clientId","expiresAt");
ALTER TABLE "PublicAuthorizationCode" ADD CONSTRAINT "PublicAuthorizationCode_clientId_tenantId_fkey"
  FOREIGN KEY ("clientId","tenantId") REFERENCES "PublicOAuthClient"("id","tenantId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ApiToken" ADD COLUMN "oauthClientId" TEXT, ADD COLUMN "oauthCodeId" TEXT;
CREATE INDEX "ApiToken_tenantId_oauthClientId_idx" ON "ApiToken"("tenantId","oauthClientId");
ALTER TABLE "ApiToken" ADD CONSTRAINT "ApiToken_oauthClientId_tenantId_fkey"
  FOREIGN KEY ("oauthClientId","tenantId") REFERENCES "PublicOAuthClient"("id","tenantId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PublicOAuthClient" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PublicOAuthClient" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PublicOAuthClient"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id',true),''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id',true),''));
ALTER TABLE "PublicAuthorizationCode" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PublicAuthorizationCode" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PublicAuthorizationCode"
  USING ("tenantId" = NULLIF(current_setting('app.current_tenant_id',true),''))
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.current_tenant_id',true),''));

-- Before client authentication no tenant can be trusted. A transaction-local
-- exact secret hash exposes one candidate for reading, never for mutation.
CREATE POLICY oauth_secret_pin ON "PublicOAuthClient" FOR SELECT TO nexus_app
  USING ("secretHash" = NULLIF(current_setting('app.integration_oauth_hash',true),''));
