-- Run log + recurring rule schedules (Agent 5: workflow & low-code engine)

-- CreateTable
CREATE TABLE "RunLogEntry" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "runKind" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL DEFAULT 0,
    "level" TEXT NOT NULL DEFAULT 'INFO',
    "step" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "data" JSONB,
    "durationMs" INTEGER,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RunLogEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RunLogEntry_tenantId_runKind_runId_seq_idx" ON "RunLogEntry"("tenantId", "runKind", "runId", "seq");

-- CreateIndex
CREATE INDEX "RunLogEntry_runId_idx" ON "RunLogEntry"("runId");

-- CreateIndex
CREATE INDEX "RunLogEntry_tenantId_createdAt_idx" ON "RunLogEntry"("tenantId", "createdAt");

-- AlterTable: recurring schedule bookkeeping on AutomationRule
ALTER TABLE "AutomationRule" ADD COLUMN "nextRunAt" TIMESTAMP(3);

-- AlterTable: how a run started (event | schedule | manual)
ALTER TABLE "AutomationRuleRun" ADD COLUMN "triggerKind" TEXT NOT NULL DEFAULT 'event';

-- CreateIndex
CREATE INDEX "AutomationRule_triggerType_isActive_nextRunAt_idx" ON "AutomationRule"("triggerType", "isActive", "nextRunAt");
