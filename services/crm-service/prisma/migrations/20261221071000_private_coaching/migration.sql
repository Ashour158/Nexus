-- A private coaching task stays in the authoring manager's task list.
-- Never copy its assessment to the notification stream.
CREATE OR REPLACE FUNCTION reminder_activity_source(r "Activity")
RETURNS TABLE (kind text, deadline timestamp, recipient text, vars jsonb, link text)
LANGUAGE sql STABLE AS $$
  SELECT 'TASK_DUE', r."dueDate", r."ownerId", jsonb_build_object('task.title',r.subject,'task.dueAt',r."dueDate" AT TIME ZONE 'UTC',
    'callback', (r."customFields"->>'callbackZone' IS NOT NULL AND r."customFields"->>'followUpOf' IS NOT NULL)), '/tasks'
  WHERE r.type = 'TASK' AND r."entityType" IS DISTINCT FROM 'COACHING' AND r.status IN ('PLANNED','IN_PROGRESS') AND r."deletedAt" IS NULL AND r."dueDate" IS NOT NULL
  UNION ALL
  SELECT 'MEETING_UPCOMING', coalesce(r."startDate",r."dueDate"), r."ownerId", jsonb_build_object('meeting.title',r.subject), '/activities'
  WHERE r.type IN ('DEMO','MEETING') AND r.status IN ('PLANNED','IN_PROGRESS') AND r."deletedAt" IS NULL AND coalesce(r."startDate",r."dueDate") IS NOT NULL
  UNION ALL
  SELECT 'FOLLOWUP_OVERDUE', r."dueDate", r."ownerId", jsonb_build_object('deal.name',r.subject,'contact.name','your contact'), '/activities'
  WHERE r.type = 'FOLLOW_UP' AND r.status IN ('PLANNED','IN_PROGRESS') AND r."deletedAt" IS NULL AND r."dueDate" IS NOT NULL;

$$;
