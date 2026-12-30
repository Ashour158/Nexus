-- Only upgrade the previous stock grant. Preserve customizations and the
-- empty-list fallback resolved from the current built-in permission matrix.
UPDATE "Role" SET permissions = permissions || '["marketing-consent:withdraw"]'::jsonb, "updatedAt" = now()
WHERE "isSystem" AND name = 'MARKETING'
  AND permissions = '["notifications:read","notifications:update","leads:read","leads:create","leads:update","contacts:read","accounts:read","analytics:read","campaigns:read","campaigns:create","campaigns:update","campaigns:delete","campaigns:send","knowledge:read"]'::jsonb;
