-- CreateEnum
CREATE TYPE "AgentAutonomyLevel" AS ENUM ('DRAFT_ONLY', 'PROPOSE_APPROVE', 'AUTO_BOUNDED', 'AUTONOMOUS');

-- CreateEnum
CREATE TYPE "AgentActionStatus" AS ENUM ('PROPOSED', 'APPROVED', 'EXECUTED', 'REJECTED', 'UNDONE', 'FAILED');

-- CreateTable
CREATE TABLE "AgentAutonomyPolicy" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "autonomyLevel" "AgentAutonomyLevel" NOT NULL DEFAULT 'PROPOSE_APPROVE',
    "vpcOnlyAi" BOOLEAN NOT NULL DEFAULT true,
    "piiRedaction" BOOLEAN NOT NULL DEFAULT true,
    "maxAutoAmount" DECIMAL(18,2),
    "allowedActions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "updatedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentAutonomyPolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentActionLog" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "actionType" TEXT NOT NULL,
    "targetEntity" TEXT NOT NULL,
    "targetId" TEXT,
    "status" "AgentActionStatus" NOT NULL DEFAULT 'PROPOSED',
    "summary" TEXT NOT NULL,
    "reasoning" TEXT,
    "beforeSnapshot" JSONB,
    "afterSnapshot" JSONB,
    "proposedPayload" JSONB NOT NULL DEFAULT '{}',
    "requestedBy" TEXT NOT NULL,
    "approvedBy" TEXT,
    "approvedAt" TIMESTAMP(3),
    "undoneBy" TEXT,
    "undoneAt" TIMESTAMP(3),
    "modelUsed" TEXT,
    "vpcEnforced" BOOLEAN NOT NULL DEFAULT true,
    "piiRedactedCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentActionLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentAutonomyPolicy_tenantId_idx" ON "AgentAutonomyPolicy"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentAutonomyPolicy_tenantId_agentId_key" ON "AgentAutonomyPolicy"("tenantId", "agentId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentAutonomyPolicy_id_tenantId_key" ON "AgentAutonomyPolicy"("id", "tenantId");

-- CreateIndex
CREATE INDEX "AgentActionLog_tenantId_status_idx" ON "AgentActionLog"("tenantId", "status");

-- CreateIndex
CREATE INDEX "AgentActionLog_tenantId_agentId_createdAt_idx" ON "AgentActionLog"("tenantId", "agentId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AgentActionLog_id_tenantId_key" ON "AgentActionLog"("id", "tenantId");
