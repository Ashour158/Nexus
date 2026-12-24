-- CRM note writes already enqueue one record-specific notification inside the write transaction.
DROP TRIGGER IF EXISTS crm_note_mentions ON "Note";
DROP FUNCTION IF EXISTS notify_crm_mentions();
