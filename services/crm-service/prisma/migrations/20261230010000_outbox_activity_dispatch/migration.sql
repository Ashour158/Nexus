-- Only CRM's versioned, independently replayable Activity projections may
-- move around unrelated tenant traffic. Unknown envelopes, real sends, and
-- other sources remain ordered on the ordinary CRM queue. Never change an
-- indexed function in place without rebuilding both expression indexes.
CREATE FUNCTION crm_activity_projection_v1(
  topic text, tenant text, entity text, event_type text, headers jsonb, payload jsonb
) RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT COALESCE(
    topic = 'nexus.platform.notifications'
    AND event_type = 'notification.requested'
    AND headers @> '{"eventType":"notification.requested","source":"crm-service"}'
    AND tenant <> '' AND jsonb_typeof(headers->'tenantId') = 'string'
    AND headers->>'tenantId' = tenant
    AND payload @> '{"channel":"reminder","source":"Activity"}'
    AND entity <> '' AND jsonb_typeof(payload->'sourceId') = 'string'
    AND payload->>'sourceId' = entity
    AND payload->>'reminderKey' IN ('TASK_DUE', 'MEETING_UPCOMING', 'FOLLOWUP_OVERDUE')
    AND jsonb_typeof(payload->'version') = 'string'
    AND payload->>'version' ~ '^[1-9][0-9]{0,18}$'
    AND (length(payload->>'version') < 19 OR
         (payload->>'version') COLLATE "C" <= '9223372036854775807')
    AND jsonb_typeof(payload->'variables') IN ('null', 'object')
    AND ((payload->'dueAt' = 'null' AND payload->'userId' = 'null' AND payload->'actionUrl' = 'null')
      OR (jsonb_typeof(payload->'userId') = 'string' AND payload->>'userId' <> ''
          AND payload->>'actionUrl' IN ('/tasks', '/activities')
          AND payload->>'dueAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$')),
    false)
$$;

-- Both PENDING and PROCESSING participate, including the front lease.
CREATE INDEX "outbox_crm_lane_dispatch_idx" ON "OutboxMessage" (
  (crm_activity_projection_v1(topic, "tenantId", "aggregateId", "eventType", headers, payload)),
  (COALESCE("tenantId", headers->>'tenantId', '')), "createdAt", id
) WHERE status IN ('PENDING', 'PROCESSING');

-- A lane cannot pass any older event for the same aggregate in the other lane.
CREATE INDEX "outbox_crm_lane_predecessor_idx" ON "OutboxMessage" (
  "aggregateId", (COALESCE("tenantId", headers->>'tenantId', '')),
  (crm_activity_projection_v1(topic, "tenantId", "aggregateId", "eventType", headers, payload)),
  "createdAt", id
) WHERE status IN ('PENDING', 'PROCESSING') AND "aggregateId" IS NOT NULL;
