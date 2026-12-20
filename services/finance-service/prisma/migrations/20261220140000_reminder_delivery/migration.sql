-- Emit only changes to scheduling inputs, transactionally with the source edit.
-- A durable revision orders cancellations and changes across relay retries.
CREATE SEQUENCE IF NOT EXISTS reminder_revision;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
    GRANT USAGE ON SEQUENCE reminder_revision TO nexus_app;
  END IF;
END $$;

CREATE FUNCTION reminder_quote_source(r "Quote")
RETURNS TABLE (kind text, deadline timestamp, recipient text, vars jsonb, link text)
LANGUAGE sql STABLE AS $$
  SELECT 'QUOTE_EXPIRING', coalesce(r."validUntil",r."expiresAt"), r."ownerId", jsonb_build_object('quote.number',r."quoteNumber",'quote.total',concat(r.total,' ',r.currency),'quote.validUntil',coalesce(r."validUntil",r."expiresAt")::date), '/quotes'
  WHERE r.status IN ('SENT','VIEWED') AND r."archivedAt" IS NULL AND coalesce(r."validUntil",r."expiresAt") IS NOT NULL;
$$;
CREATE FUNCTION reminder_quote_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_id text := coalesce(NEW.id, OLD.id);
  tenant text := coalesce(NEW."tenantId", OLD."tenantId");
  source_row "Quote";
  old_row "Quote";
  change record;
BEGIN
  IF TG_OP <> 'DELETE' THEN source_row := NEW; END IF;
  IF TG_OP <> 'INSERT' THEN old_row := OLD; END IF;
  FOR change IN
    SELECT coalesce(a.kind,b.kind) AS kind, a.deadline, a.recipient, a.vars, a.link
    FROM reminder_quote_source(source_row) a FULL JOIN reminder_quote_source(old_row) b ON a.kind=b.kind
    WHERE (a.recipient IS NOT NULL OR b.recipient IS NOT NULL)
      AND (a.deadline,a.recipient,a.vars) IS DISTINCT FROM (b.deadline,b.recipient,b.vars)
  LOOP
    INSERT INTO "OutboxMessage" (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt")
    VALUES (gen_random_uuid()::text, 'nexus.platform.notifications', tenant, row_id, 'notification.requested',
      jsonb_build_object('eventType','notification.requested','tenantId',tenant,'source','finance-service'),
      jsonb_build_object('channel','reminder','source','Quote','sourceId',row_id,'reminderKey',change.kind,
        'version',nextval('reminder_revision')::text, 'dueAt',change.deadline AT TIME ZONE 'UTC',
        'userId',change.recipient,'variables',change.vars,'actionUrl',change.link),
      'PENDING',now(),now());
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER reminder_quote_delta AFTER INSERT OR UPDATE OR DELETE ON "Quote"
FOR EACH ROW EXECUTE FUNCTION reminder_quote_change();

CREATE FUNCTION reminder_invoice_source(r "Invoice")
RETURNS TABLE (kind text, deadline timestamp, recipient text, vars jsonb, link text)
LANGUAGE sql STABLE AS $$
  SELECT 'INVOICE_DUE', r."dueDate", (SELECT "ownerId" FROM "SalesOrder" WHERE "tenantId" = r."tenantId" AND id = r."orderId"), jsonb_build_object('invoice.number',r."invoiceNumber",'invoice.total',concat(r.total,' ',r.currency),'invoice.dueDate',r."dueDate"::date), '/invoices'
  WHERE r.status IN ('SENT','PARTIAL') AND r."dueDate" IS NOT NULL
  UNION ALL
  SELECT 'INVOICE_OVERDUE', r."dueDate", (SELECT "ownerId" FROM "SalesOrder" WHERE "tenantId" = r."tenantId" AND id = r."orderId"), jsonb_build_object('invoice.number',r."invoiceNumber",'invoice.total',concat(r.total,' ',r.currency),'invoice.dueDate',r."dueDate"::date), '/invoices'
  WHERE r.status IN ('OVERDUE','PARTIAL','SENT') AND r."dueDate" IS NOT NULL;
$$;
CREATE FUNCTION reminder_invoice_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_id text := coalesce(NEW.id, OLD.id);
  tenant text := coalesce(NEW."tenantId", OLD."tenantId");
  source_row "Invoice";
  old_row "Invoice";
  change record;
BEGIN
  IF TG_OP <> 'DELETE' THEN source_row := NEW; END IF;
  IF TG_OP <> 'INSERT' THEN old_row := OLD; END IF;
  FOR change IN
    SELECT coalesce(a.kind,b.kind) AS kind, a.deadline, a.recipient, a.vars, a.link
    FROM reminder_invoice_source(source_row) a FULL JOIN reminder_invoice_source(old_row) b ON a.kind=b.kind
    WHERE (a.recipient IS NOT NULL OR b.recipient IS NOT NULL)
      AND (a.deadline,a.recipient,a.vars) IS DISTINCT FROM (b.deadline,b.recipient,b.vars)
  LOOP
    INSERT INTO "OutboxMessage" (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt")
    VALUES (gen_random_uuid()::text, 'nexus.platform.notifications', tenant, row_id, 'notification.requested',
      jsonb_build_object('eventType','notification.requested','tenantId',tenant,'source','finance-service'),
      jsonb_build_object('channel','reminder','source','Invoice','sourceId',row_id,'reminderKey',change.kind,
        'version',nextval('reminder_revision')::text, 'dueAt',change.deadline AT TIME ZONE 'UTC',
        'userId',change.recipient,'variables',change.vars,'actionUrl',change.link),
      'PENDING',now(),now());
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER reminder_invoice_delta AFTER INSERT OR UPDATE OR DELETE ON "Invoice"
FOR EACH ROW EXECUTE FUNCTION reminder_invoice_change();

CREATE FUNCTION reminder_contract_source(r "Contract")
RETURNS TABLE (kind text, deadline timestamp, recipient text, vars jsonb, link text)
LANGUAGE sql STABLE AS $$
  SELECT 'SUBSCRIPTION_RENEWAL', r."endDate", r."ownerId", jsonb_build_object('account.name',r.name,'subscription.renewalDate',r."endDate"::date), '/contracts'
  WHERE r.status = 'ACTIVE' AND r."deletedAt" IS NULL AND r."endDate" IS NOT NULL;
$$;
CREATE FUNCTION reminder_contract_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_id text := coalesce(NEW.id, OLD.id);
  tenant text := coalesce(NEW."tenantId", OLD."tenantId");
  source_row "Contract";
  old_row "Contract";
  change record;
BEGIN
  IF TG_OP <> 'DELETE' THEN source_row := NEW; END IF;
  IF TG_OP <> 'INSERT' THEN old_row := OLD; END IF;
  FOR change IN
    SELECT coalesce(a.kind,b.kind) AS kind, a.deadline, a.recipient, a.vars, a.link
    FROM reminder_contract_source(source_row) a FULL JOIN reminder_contract_source(old_row) b ON a.kind=b.kind
    WHERE (a.recipient IS NOT NULL OR b.recipient IS NOT NULL)
      AND (a.deadline,a.recipient,a.vars) IS DISTINCT FROM (b.deadline,b.recipient,b.vars)
  LOOP
    INSERT INTO "OutboxMessage" (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt")
    VALUES (gen_random_uuid()::text, 'nexus.platform.notifications', tenant, row_id, 'notification.requested',
      jsonb_build_object('eventType','notification.requested','tenantId',tenant,'source','finance-service'),
      jsonb_build_object('channel','reminder','source','Contract','sourceId',row_id,'reminderKey',change.kind,
        'version',nextval('reminder_revision')::text, 'dueAt',change.deadline AT TIME ZONE 'UTC',
        'userId',change.recipient,'variables',change.vars,'actionUrl',change.link),
      'PENDING',now(),now());
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER reminder_contract_delta AFTER INSERT OR UPDATE OR DELETE ON "Contract"
FOR EACH ROW EXECUTE FUNCTION reminder_contract_change();
