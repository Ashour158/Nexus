-- Scoped API tokens for the external integration surface.
CREATE TABLE "ApiToken" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "tokenPrefix" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdBy" TEXT,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApiToken_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ApiToken_tokenHash_key" ON "ApiToken"("tokenHash");
CREATE INDEX "ApiToken_tenantId_idx" ON "ApiToken"("tenantId");
CREATE INDEX "ApiToken_tokenPrefix_idx" ON "ApiToken"("tokenPrefix");

-- Webhook delivery: exactly-once fan-out per (subscription, event) and a lease
-- so a crashed worker's in-flight delivery is retried instead of lost.
ALTER TABLE "WebhookDelivery" DROP CONSTRAINT IF EXISTS "WebhookDelivery_idempotencyKey_key";
ALTER TABLE "WebhookDelivery" ADD COLUMN IF NOT EXISTS "lockedAt" TIMESTAMP(3);
ALTER TABLE "WebhookDelivery" ADD COLUMN IF NOT EXISTS "lockedUntil" TIMESTAMP(3);
ALTER TABLE "WebhookDelivery" ADD COLUMN IF NOT EXISTS "lockedBy" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "WebhookDelivery_subscriptionId_idempotencyKey_key"
    ON "WebhookDelivery"("subscriptionId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "WebhookDelivery_status_lockedUntil_idx"
    ON "WebhookDelivery"("status", "lockedUntil");
