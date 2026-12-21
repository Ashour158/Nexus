-- Preserve tenant-defined roles and intentionally restricted grants.
UPDATE "Role" SET permissions = permissions || '["commission:dispute"]'::jsonb
WHERE "isSystem" AND name = 'SALES_REP' AND jsonb_typeof(permissions) = 'array'
  AND permissions ? 'leads:read:own' AND NOT (permissions ? 'commission:dispute');
-- Existing finance approvers keep their review authority. A tenant must
-- explicitly appoint separate payment confirmers for existing deployments.
