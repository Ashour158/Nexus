-- Run with psql -X -v tenant_id=... -v source=Activity. Preview by default.
-- Use -v apply=true to queue reminders for a reviewed tenant and source.
-- Process existing records in bounded pages. Set -v after_id=... to resume.
\set ON_ERROR_STOP on
\if :{?apply}
\else
  \set apply false
\endif
\if :{?after_id}
\else
  \set after_id ''
\endif

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
SET LOCAL ROLE nexus_app;
SELECT set_config('app.current_tenant_id', :'tenant_id', true);
SELECT set_config('app.seed_source', :'source', true), set_config('app.seed_after', :'after_id', true);

DO $seed$
DECLARE
  tenant text := nullif(current_setting('app.current_tenant_id'),'');
  src text := current_setting('app.seed_source');
  position_id text := current_setting('app.seed_after');
  svc text;
  record_row record;
  processed int := 0;
  emitted int := 0;
  added int;
BEGIN
  IF tenant IS NULL THEN RAISE EXCEPTION 'A tenant id is required'; END IF;
  svc := CASE
    WHEN src IN ('Activity','Deal','Lead') THEN 'crm-service'
    WHEN src IN ('Quote','Invoice','Contract') THEN 'finance-service'
    WHEN src = 'Ticket' THEN 'ticket-service'
    WHEN src = 'ApprovalRequest' THEN 'approval-service'
  END;
  IF svc IS NULL THEN RAISE EXCEPTION 'Unsupported reminder source'; END IF;
  -- Lock each record before allocating a revision. Edits that follow this
  -- import must always get higher revisions, including cancellations.
  FOR record_row IN EXECUTE format(
      'SELECT id FROM %I WHERE "tenantId"=$1 AND id>$2 ORDER BY id LIMIT 500 FOR UPDATE',src)
    USING tenant, position_id
  LOOP
    position_id := record_row.id;
    processed := processed+1;
    IF src = 'ApprovalRequest' THEN
      PERFORM reminder_approval_emit(r,s,false)
        FROM "ApprovalRequest" r JOIN "ApprovalStep" s ON s."requestId" = r.id
        WHERE r.id=position_id AND r."tenantId"=tenant AND r.status='PENDING' AND s.status='PENDING'
        FOR UPDATE OF s;
    ELSE
      EXECUTE format($sql$
        INSERT INTO "OutboxMessage" (id,topic,"tenantId","aggregateId","eventType",headers,payload,status,"createdAt","updatedAt")
        SELECT gen_random_uuid()::text,'nexus.platform.notifications',$1,r.id,'notification.requested',
          jsonb_build_object('tenantId',$1,'source',$3,'eventType','notification.requested'),
          jsonb_build_object('channel','reminder','source',$4,'sourceId',r.id,'reminderKey',m.kind,
            'version',nextval('reminder_revision')::text,'dueAt',m.deadline AT TIME ZONE 'UTC',
            'userId',m.recipient,'variables',m.vars,'actionUrl',m.link),
          'PENDING',now(),now()
        FROM %I r CROSS JOIN LATERAL %I(r) m
        WHERE r."tenantId"=$1 AND r.id=$2 AND m.recipient IS NOT NULL
      $sql$,src,'reminder_'||lower(src)||'_source') USING tenant,position_id,svc,src;
    END IF;
    GET DIAGNOSTICS added = ROW_COUNT;
    emitted := emitted+added;
  END LOOP;
  RAISE NOTICE 'Examined %, queued %, last id %',processed,emitted,position_id;
END
$seed$;
\if :apply
  COMMIT;
\else
  ROLLBACK;
\endif
