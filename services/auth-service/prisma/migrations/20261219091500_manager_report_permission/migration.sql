-- Backfill only provisioned system roles with matching source grants.
-- Preserve custom roles and explicitly restricted report grants.
UPDATE "Role"
SET permissions = permissions || jsonb_build_array(CASE name
  WHEN 'ADMIN' THEN 'reports:read:all' ELSE 'reports:read:team' END)
WHERE "isSystem" AND jsonb_typeof(permissions) = 'array'
  AND ((name = 'ADMIN' AND permissions ? 'deals:*')
    OR (name = 'SALES_MANAGER' AND permissions ? 'deals:read:team'))
  AND NOT (permissions ?| array['reports:*','reports:read','reports:read:own','reports:read:team','reports:read:all']);
