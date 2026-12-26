-- Keep both ready rows and live leases in the index. An in-progress event
-- must prevent another relay from publishing its tenant's next event first.
-- Older CRM writers populated only the tenant header.
CREATE INDEX IF NOT EXISTS "outbox_crm_tenant_dispatch_idx"
ON "OutboxMessage" ((COALESCE("tenantId", headers->>'tenantId', '')), "createdAt", id)
WHERE status IN ('PENDING', 'PROCESSING');
