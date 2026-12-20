-- Emit only changes to scheduling inputs, transactionally with the source edit.
-- A durable revision orders cancellations and changes across relay retries.
CREATE SEQUENCE IF NOT EXISTS reminder_revision;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
    GRANT USAGE ON SEQUENCE reminder_revision TO nexus_app;
  END IF;
END $$;

-- The parent determines tenant, open state and active level. Parallel
-- approvers each have their own source id and cancellation history.
CREATE FUNCTION reminder_approval_emit(req "ApprovalRequest", step "ApprovalStep", removed boolean)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  eligible boolean := NOT removed AND req.status = 'PENDING' AND step.status = 'PENDING'
    AND step."order" = (SELECT min(s."order") FROM "ApprovalStep" s
      WHERE s."requestId" = req.id AND s."order" >= req."currentStep");
BEGIN
  INSERT INTO "OutboxMessage" (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt")
  VALUES (gen_random_uuid()::text, 'nexus.platform.notifications', req."tenantId", step.id, 'notification.requested',
    jsonb_build_object('eventType','notification.requested','tenantId',req."tenantId",'source','approval-service'),
    jsonb_build_object('channel','reminder','source','ApprovalStep','sourceId',step.id,'reminderKey','APPROVAL_PENDING',
      'version',nextval('reminder_revision')::text,
      'dueAt',CASE WHEN eligible THEN greatest(step."createdAt",req."updatedAt") AT TIME ZONE 'UTC' END,
      'userId',CASE WHEN eligible THEN step."approverId" END,
      'variables',jsonb_build_object('approval.title',req.module),'actionUrl','/approvals'),
    'PENDING',now(),now());
END $$;

CREATE FUNCTION reminder_step_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  req "ApprovalRequest";
BEGIN
  SELECT * INTO req FROM "ApprovalRequest" WHERE id = coalesce(NEW."requestId", OLD."requestId");
  IF FOUND THEN
    PERFORM reminder_approval_emit(req, coalesce(NEW, OLD), TG_OP = 'DELETE');
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER reminder_step_delta AFTER INSERT OR UPDATE OF status, "approverId" OR DELETE ON "ApprovalStep"
FOR EACH ROW EXECUTE FUNCTION reminder_step_change();

CREATE FUNCTION reminder_request_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Capture cancellations before child rows disappear on cascade.
  PERFORM reminder_approval_emit(coalesce(NEW,OLD), s, TG_OP = 'DELETE')
    FROM "ApprovalStep" s WHERE s."requestId" = OLD.id AND s.status = 'PENDING';
  RETURN coalesce(NEW,OLD);
END $$;
CREATE TRIGGER reminder_request_delta AFTER UPDATE OF status, "currentStep" ON "ApprovalRequest"
FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status OR NEW."currentStep" IS DISTINCT FROM OLD."currentStep")
EXECUTE FUNCTION reminder_request_change();
CREATE TRIGGER reminder_request_removed BEFORE DELETE ON "ApprovalRequest"
FOR EACH ROW EXECUTE FUNCTION reminder_request_change();
