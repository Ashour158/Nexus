-- Run against the existing billing database before deploying receipt identity.
-- Compare the listed payment IDs with bank records, payment.received outbox
-- entries and Finance postings. Resolve duplicate references and missing
-- identities in the source metadata with Finance approval before enabling
-- receipts. Preserve audit history and reconcile invoice and subscriber status.
BEGIN READ ONLY;
SET LOCAL row_security = off;
WITH identities AS (
  SELECT "tenantId", id, "invoiceId", status, "stripePaymentIntentId",
         NULLIF(upper(btrim(metadata->>'reference')), '') AS ref,
         NULLIF(btrim(metadata->>'idempotencyKey'), '') AS key
  FROM "Payment"
), flagged AS (
  SELECT *,
    ref IS NOT NULL AND count(*) OVER (PARTITION BY "tenantId", ref) > 1 AS duplicate_reference,
    key IS NOT NULL AND count(*) OVER (PARTITION BY "tenantId", key) > 1 AS duplicate_key,
    status = 'COMPLETED' AND ref IS NULL AND key IS NULL
      AND NULLIF(btrim("stripePaymentIntentId"), '') IS NULL AS missing_identity
  FROM identities
)
SELECT "tenantId", "invoiceId", id, duplicate_reference, duplicate_key, missing_identity
FROM flagged WHERE duplicate_reference OR duplicate_key OR missing_identity
ORDER BY "tenantId", "invoiceId", id;
COMMIT;
