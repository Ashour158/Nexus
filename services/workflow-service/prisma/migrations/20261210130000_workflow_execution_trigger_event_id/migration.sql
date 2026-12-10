-- Idempotency for the event-keyed trigger consumer: one execution per
-- (workflow, source event id).
--
-- Nullable on purpose: executions started by the scheduler, by a manual run or
-- as a fork branch carry no source event. Postgres treats NULLs as distinct in a
-- unique index, so those rows are not constrained by it.

-- AlterTable
ALTER TABLE "WorkflowExecution" ADD COLUMN "triggerEventId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowExecution_workflowId_triggerEventId_key" ON "WorkflowExecution"("workflowId", "triggerEventId");
