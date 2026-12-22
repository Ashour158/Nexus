-- Account for the two default orderings (new and previously upgraded tenants).
-- Preserve custom grants and never touch non-system roles.
UPDATE "Role"
SET permissions = permissions || '["notifications:read","notifications:update"]'::jsonb, "updatedAt" = NOW()
WHERE "isSystem" AND name = 'ADMIN'
  AND permissions IN (
    '["approvals:*","notes:*","users:*","settings:*","audit:read","integrations:*","roles:*","leads:*","contacts:*","accounts:*","deals:*","quotes:*","activities:*","products:*","invoices:*","billing:*","contracts:*","commission:*","workflows:*","analytics:*","reports:read:all","blueprints:*","documents:*","data:*","tickets:*","campaigns:*","knowledge:*"]'::jsonb,
    '["users:*","settings:*","audit:read","integrations:*","roles:*","leads:*","contacts:*","accounts:*","deals:*","quotes:*","activities:*","products:*","invoices:*","billing:*","contracts:*","commission:*","workflows:*","analytics:*","reports:read:all","blueprints:*","documents:*","data:*","tickets:*","campaigns:*","knowledge:*","approvals:*","notes:*"]'::jsonb
  );
