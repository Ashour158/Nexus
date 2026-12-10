-- 20261210120500 tried to remove the single-column unique index on
-- WebhookDelivery with ALTER TABLE ... DROP CONSTRAINT IF EXISTS
-- "WebhookDelivery_idempotencyKey_key". That object is a unique INDEX created by
-- CREATE UNIQUE INDEX, not a table constraint, so the statement did nothing and
-- IF EXISTS kept it silent. The index and its non-unique twin are still there on
-- every database built from this chain, while the datamodel declares only the
-- composite (subscriptionId, idempotencyKey) and production, built with db push,
-- has only the composite. This migration finishes the drop that was intended.
-- DropIndex
DROP INDEX "WebhookDelivery_idempotencyKey_idx";

-- DropIndex
DROP INDEX "WebhookDelivery_idempotencyKey_key";

