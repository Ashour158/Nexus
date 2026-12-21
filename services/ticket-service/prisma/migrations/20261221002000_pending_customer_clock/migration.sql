ALTER TABLE "Ticket" ADD COLUMN "slaPausedAt" TIMESTAMP(3);
CREATE OR REPLACE FUNCTION reminder_ticket_source(r "Ticket")
RETURNS TABLE (kind text, deadline timestamp, recipient text, vars jsonb, link text)
LANGUAGE sql STABLE AS $$
  SELECT 'SLA_BREACH_WARNING', least(CASE WHEN r."firstRespondedAt" IS NULL THEN r."firstResponseDueAt" END, r."resolutionDueAt"), r."assigneeId", jsonb_build_object('ticket.subject',r.subject), '/tickets'
  WHERE r."slaPausedAt" IS NULL AND r.status NOT IN ('RESOLVED','CLOSED') AND r."deletedAt" IS NULL AND least(CASE WHEN r."firstRespondedAt" IS NULL THEN r."firstResponseDueAt" END, r."resolutionDueAt") IS NOT NULL;
$$;

-- Start pausing existing customer waits at cutover. Do not invent historical elapsed time.
UPDATE "Ticket" SET "slaPausedAt" = now() AT TIME ZONE 'UTC'
WHERE status = 'PENDING' AND "deletedAt" IS NULL;
