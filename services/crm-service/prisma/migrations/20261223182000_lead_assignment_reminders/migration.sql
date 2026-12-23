-- An Auth user may own a lead without a CRM SalesRep shadow row. The queue's
-- needsAssignment flag, not the nullable rep link alone, identifies pending work.
BEGIN;
CREATE OR REPLACE FUNCTION reminder_lead_source(r "Lead")
RETURNS TABLE (kind text, deadline timestamp, recipient text, vars jsonb, link text)
LANGUAGE sql STABLE AS $$
  SELECT 'LEAD_UNASSIGNED', r."createdAt", r."ownerId",
    jsonb_build_object('lead.name', concat_ws(' ', r."firstName", r."lastName")), '/leads'
  WHERE r.status = 'NEW' AND r."needsAssignment" AND r."assignedTo" IS NULL
    AND r."deletedAt" IS NULL AND r."createdAt" IS NOT NULL;
$$;

-- Retire schedules produced by the old predicate. The notification service
-- retains the version even after cancellation, so a late replay cannot rearm it.
WITH affected AS (
  SELECT id, "tenantId" FROM "Lead"
  WHERE status = 'NEW' AND NOT "needsAssignment" AND "assignedTo" IS NULL
    AND "deletedAt" IS NULL
  ORDER BY id FOR UPDATE
)
INSERT INTO "OutboxMessage"
  (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, 'nexus.platform.notifications', "tenantId", id, 'notification.requested',
  jsonb_build_object('eventType', 'notification.requested', 'tenantId', "tenantId", 'source', 'crm-service'),
  jsonb_build_object('channel', 'reminder', 'source', 'Lead', 'sourceId', id, 'reminderKey', 'LEAD_UNASSIGNED',
    'version', nextval('reminder_revision')::text, 'dueAt', NULL, 'userId', NULL, 'variables', NULL, 'actionUrl', NULL),
  'PENDING', now(), now()
FROM affected;
COMMIT;
