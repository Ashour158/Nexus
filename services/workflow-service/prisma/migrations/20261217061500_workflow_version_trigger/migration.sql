-- Legacy versions omitted the trigger. Leave them explicit and read-only.
ALTER TABLE "WorkflowVersion"
  ADD COLUMN IF NOT EXISTS "trigger" TEXT,
  ADD COLUMN IF NOT EXISTS "triggerConditions" JSONB;
