-- Invoice reminders follow the sales order owner. Reassigning an order
-- changes the recipient even when no invoice field was edited.
CREATE FUNCTION reminder_invoice_owner_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  invoice_row "Invoice";
  change record;
BEGIN
  FOR invoice_row IN
    SELECT * FROM "Invoice" WHERE "tenantId" = NEW."tenantId" AND "orderId" = NEW.id
    ORDER BY id FOR UPDATE
  LOOP
    FOR change IN SELECT * FROM reminder_invoice_source(invoice_row)
    LOOP
      INSERT INTO "OutboxMessage" (id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt")
      VALUES (gen_random_uuid()::text, 'nexus.platform.notifications', NEW."tenantId", invoice_row.id, 'notification.requested',
        jsonb_build_object('eventType','notification.requested','tenantId',NEW."tenantId",'source','finance-service'),
        jsonb_build_object('channel','reminder','source','Invoice','sourceId',invoice_row.id,'reminderKey',change.kind,
          'version',nextval('reminder_revision')::text,'dueAt',change.deadline AT TIME ZONE 'UTC',
          'userId',NEW."ownerId",'variables',change.vars,'actionUrl',change.link),
        'PENDING',now(),now());
    END LOOP;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER reminder_order_owner_delta AFTER UPDATE OF "ownerId" ON "SalesOrder"
FOR EACH ROW WHEN (OLD."ownerId" IS DISTINCT FROM NEW."ownerId")
EXECUTE FUNCTION reminder_invoice_owner_change();
