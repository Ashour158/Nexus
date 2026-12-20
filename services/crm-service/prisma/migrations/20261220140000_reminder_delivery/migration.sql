-- Emit only changes to scheduling inputs, transactionally with the source edit.
-- A durable revision orders cancellations and changes across relay retries.
CREATE SEQUENCE IF NOT EXISTS reminder_revision;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
    GRANT USAGE ON SEQUENCE reminder_revision TO nexus_app;
  END IF;
END $$;

CREATE FUNCTION reminder_activity_source(r "Activity")
RETURNS TABLE (kind text, deadline timestamp, recipient text, vars jsonb, link text)
LANGUAGE sql STABLE AS $$
  SELECT 'TASK_DUE', r."dueDate", r."ownerId", jsonb_build_object('task.title',r.subject,'task.dueAt',r."dueDate" AT TIME ZONE 'UTC'), '/tasks'
  WHERE r.type = 'TASK' AND r.status IN ('PLANNED','IN_PROGRESS') AND r."deletedAt" IS NULL AND r."dueDate" IS NOT NULL
  UNION ALL
  SELECT 'MEETING_UPCOMING', coalesce(r."startDate",r."dueDate"), r."ownerId", jsonb_build_object('meeting.title',r.subject), '/activities'
  WHERE r.type IN ('DEMO','MEETING') AND r.status IN ('PLANNED','IN_PROGRESS') AND r."deletedAt" IS NULL AND coalesce(r."startDate",r."dueDate") IS NOT NULL
  UNION ALL
  SELECT 'FOLLOWUP_OVERDUE', r."dueDate", r."ownerId", jsonb_build_object('deal.name',r.subject,'contact.name','your contact'), '/activities'
  WHERE r.type = 'FOLLOW_UP' AND r.status IN ('PLANNED','IN_PROGRESS') AND r."deletedAt" IS NULL AND r."dueDate" IS NOT NULL;
$$;
CREATE FUNCTION reminder_activity_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_id text := coalesce(NEW.id, OLD.id);
  tenant text := coalesce(NEW."tenantId", OLD."tenantId");
  source_row "Activity";
  old_row "Activity";
  change record;
BEGIN
  IF TG_OP <> 'DELETE' THEN source_row := NEW; END IF;
  IF TG_OP <> 'INSERT' THEN old_row := OLD; END IF;
  FOR change IN
    SELECT coalesce(a.kind,b.kind) AS kind, a.deadline, a.recipient, a.vars, a.link
    FROM reminder_activity_source(source_row) a FULL JOIN reminder_activity_source(old_row) b ON a.kind=b.kind
    WHERE (a.recipient IS NOT NULL OR b.recipient IS NOT NULL)
      AND (a.deadline,a.recipient,a.vars) IS DISTINCT FROM (b.deadline,b.recipient,b.vars)
  LOOP
    INSERT INTO "OutboxMessage" (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt")
    VALUES (gen_random_uuid()::text, 'nexus.platform.notifications', tenant, row_id, 'notification.requested',
      jsonb_build_object('eventType','notification.requested','tenantId',tenant,'source','crm-service'),
      jsonb_build_object('channel','reminder','source','Activity','sourceId',row_id,'reminderKey',change.kind,
        'version',nextval('reminder_revision')::text, 'dueAt',change.deadline AT TIME ZONE 'UTC',
        'userId',change.recipient,'variables',change.vars,'actionUrl',change.link),
      'PENDING',now(),now());
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER reminder_activity_delta AFTER INSERT OR UPDATE OR DELETE ON "Activity"
FOR EACH ROW EXECUTE FUNCTION reminder_activity_change();

CREATE FUNCTION reminder_deal_source(r "Deal")
RETURNS TABLE (kind text, deadline timestamp, recipient text, vars jsonb, link text)
LANGUAGE sql STABLE AS $$
  SELECT 'DEAL_CLOSING_SOON', r."expectedCloseDate", r."ownerId", jsonb_build_object('deal.name',r.name,'deal.closeDate',r."expectedCloseDate"::date), '/deals'
  WHERE r.status = 'OPEN' AND r."deletedAt" IS NULL AND r."expectedCloseDate" IS NOT NULL;
$$;
CREATE FUNCTION reminder_deal_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_id text := coalesce(NEW.id, OLD.id);
  tenant text := coalesce(NEW."tenantId", OLD."tenantId");
  source_row "Deal";
  old_row "Deal";
  change record;
BEGIN
  IF TG_OP <> 'DELETE' THEN source_row := NEW; END IF;
  IF TG_OP <> 'INSERT' THEN old_row := OLD; END IF;
  FOR change IN
    SELECT coalesce(a.kind,b.kind) AS kind, a.deadline, a.recipient, a.vars, a.link
    FROM reminder_deal_source(source_row) a FULL JOIN reminder_deal_source(old_row) b ON a.kind=b.kind
    WHERE (a.recipient IS NOT NULL OR b.recipient IS NOT NULL)
      AND (a.deadline,a.recipient,a.vars) IS DISTINCT FROM (b.deadline,b.recipient,b.vars)
  LOOP
    INSERT INTO "OutboxMessage" (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt")
    VALUES (gen_random_uuid()::text, 'nexus.platform.notifications', tenant, row_id, 'notification.requested',
      jsonb_build_object('eventType','notification.requested','tenantId',tenant,'source','crm-service'),
      jsonb_build_object('channel','reminder','source','Deal','sourceId',row_id,'reminderKey',change.kind,
        'version',nextval('reminder_revision')::text, 'dueAt',change.deadline AT TIME ZONE 'UTC',
        'userId',change.recipient,'variables',change.vars,'actionUrl',change.link),
      'PENDING',now(),now());
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER reminder_deal_delta AFTER INSERT OR UPDATE OR DELETE ON "Deal"
FOR EACH ROW EXECUTE FUNCTION reminder_deal_change();

CREATE FUNCTION reminder_lead_source(r "Lead")
RETURNS TABLE (kind text, deadline timestamp, recipient text, vars jsonb, link text)
LANGUAGE sql STABLE AS $$
  SELECT 'LEAD_UNASSIGNED', r."createdAt", r."ownerId", jsonb_build_object('lead.name',concat_ws(' ',r."firstName",r."lastName")), '/leads'
  WHERE r.status = 'NEW' AND r."assignedTo" IS NULL AND r."deletedAt" IS NULL AND r."createdAt" IS NOT NULL;
$$;
CREATE FUNCTION reminder_lead_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_id text := coalesce(NEW.id, OLD.id);
  tenant text := coalesce(NEW."tenantId", OLD."tenantId");
  source_row "Lead";
  old_row "Lead";
  change record;
BEGIN
  IF TG_OP <> 'DELETE' THEN source_row := NEW; END IF;
  IF TG_OP <> 'INSERT' THEN old_row := OLD; END IF;
  FOR change IN
    SELECT coalesce(a.kind,b.kind) AS kind, a.deadline, a.recipient, a.vars, a.link
    FROM reminder_lead_source(source_row) a FULL JOIN reminder_lead_source(old_row) b ON a.kind=b.kind
    WHERE (a.recipient IS NOT NULL OR b.recipient IS NOT NULL)
      AND (a.deadline,a.recipient,a.vars) IS DISTINCT FROM (b.deadline,b.recipient,b.vars)
  LOOP
    INSERT INTO "OutboxMessage" (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt")
    VALUES (gen_random_uuid()::text, 'nexus.platform.notifications', tenant, row_id, 'notification.requested',
      jsonb_build_object('eventType','notification.requested','tenantId',tenant,'source','crm-service'),
      jsonb_build_object('channel','reminder','source','Lead','sourceId',row_id,'reminderKey',change.kind,
        'version',nextval('reminder_revision')::text, 'dueAt',change.deadline AT TIME ZONE 'UTC',
        'userId',change.recipient,'variables',change.vars,'actionUrl',change.link),
      'PENDING',now(),now());
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER reminder_lead_delta AFTER INSERT OR UPDATE OR DELETE ON "Lead"
FOR EACH ROW EXECUTE FUNCTION reminder_lead_change();

-- CRM owns the note edited by the web app. Never copy its text to the event bus.
CREATE FUNCTION notify_crm_mentions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "OutboxMessage" (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt")
  SELECT gen_random_uuid()::text, 'nexus.platform.notifications', NEW."tenantId", NEW.id, 'note.mentioned',
    jsonb_build_object('eventType','note.mentioned','tenantId',NEW."tenantId",'source','crm-service'),
    jsonb_build_object('userId',recipient,'noteId',NEW.id,'authorId',NEW."authorId",
      'title','You were mentioned in a note','body','Open Notes to review the mention.','actionUrl','/notes'),
    'PENDING',now(),now()
  FROM (SELECT DISTINCT unnest(NEW.mentions) AS recipient
        EXCEPT SELECT unnest(OLD.mentions)) added
  WHERE recipient <> NEW."authorId" AND btrim(recipient) <> '';
  RETURN NULL;
END $$;
CREATE TRIGGER crm_note_mentions AFTER INSERT OR UPDATE OF mentions ON "Note"
FOR EACH ROW WHEN (NEW."deletedAt" IS NULL) EXECUTE FUNCTION notify_crm_mentions();
