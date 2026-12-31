-- Only repair pending kit events whose tenant and type agree with their payload.
-- Never replay acknowledged messages or replace an existing, conflicting identity.
UPDATE "OutboxMessage"
SET headers = headers || jsonb_build_object(
  'eventType', "eventType", 'tenantId', "tenantId", 'source', 'finance-service')
WHERE status = 'PENDING' AND topic = 'nexus.finance.quotes'
  AND "aggregateType" = 'product_kit'
  AND "eventType" IN ('kit.created','kit.updated','kit.deleted')
  AND payload->>'type' = "eventType" AND payload->>'tenantId' = "tenantId"
  AND jsonb_typeof(headers) = 'object' AND NOT (headers ?| ARRAY['tenantId','eventType','source']);
