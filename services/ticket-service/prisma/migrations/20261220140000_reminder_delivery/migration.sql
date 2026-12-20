-- Emit only changes to scheduling inputs, transactionally with the source edit.
-- A durable revision orders cancellations and changes across relay retries.
CREATE SEQUENCE IF NOT EXISTS reminder_revision;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
    GRANT USAGE ON SEQUENCE reminder_revision TO nexus_app;
  END IF;
END $$;

CREATE FUNCTION reminder_ticket_source(r "Ticket")
RETURNS TABLE (kind text, deadline timestamp, recipient text, vars jsonb, link text)
LANGUAGE sql STABLE AS $$
  SELECT 'SLA_BREACH_WARNING', least(CASE WHEN r."firstRespondedAt" IS NULL THEN r."firstResponseDueAt" END, r."resolutionDueAt"), r."assigneeId", jsonb_build_object('ticket.subject',r.subject), '/tickets'
  WHERE r.status NOT IN ('RESOLVED','CLOSED') AND r."deletedAt" IS NULL AND least(CASE WHEN r."firstRespondedAt" IS NULL THEN r."firstResponseDueAt" END, r."resolutionDueAt") IS NOT NULL;
$$;
CREATE FUNCTION reminder_ticket_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_id text := coalesce(NEW.id, OLD.id);
  tenant text := coalesce(NEW."tenantId", OLD."tenantId");
  source_row "Ticket";
  old_row "Ticket";
  change record;
BEGIN
  IF TG_OP <> 'DELETE' THEN source_row := NEW; END IF;
  IF TG_OP <> 'INSERT' THEN old_row := OLD; END IF;
  FOR change IN
    SELECT coalesce(a.kind,b.kind) AS kind, a.deadline, a.recipient, a.vars, a.link
    FROM reminder_ticket_source(source_row) a FULL JOIN reminder_ticket_source(old_row) b ON a.kind=b.kind
    WHERE (a.recipient IS NOT NULL OR b.recipient IS NOT NULL)
      AND (a.deadline,a.recipient,a.vars) IS DISTINCT FROM (b.deadline,b.recipient,b.vars)
  LOOP
    INSERT INTO "OutboxMessage" (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt")
    VALUES (gen_random_uuid()::text, 'nexus.platform.notifications', tenant, row_id, 'notification.requested',
      jsonb_build_object('eventType','notification.requested','tenantId',tenant,'source','ticket-service'),
      jsonb_build_object('channel','reminder','source','Ticket','sourceId',row_id,'reminderKey',change.kind,
        'version',nextval('reminder_revision')::text, 'dueAt',change.deadline AT TIME ZONE 'UTC',
        'userId',change.recipient,'variables',change.vars,'actionUrl',change.link),
      'PENDING',now(),now());
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER reminder_ticket_delta AFTER INSERT OR UPDATE OR DELETE ON "Ticket"
FOR EACH ROW EXECUTE FUNCTION reminder_ticket_change();
