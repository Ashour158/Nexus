-- CreateEnum
CREATE TYPE "DeadLetterStatus" AS ENUM ('PENDING', 'REPLAYED', 'DISCARDED');

-- CreateTable
CREATE TABLE "DeadLetterEvent" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "eventId" TEXT,
    "payload" JSONB NOT NULL,
    "headers" JSONB,
    "error" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "status" "DeadLetterStatus" NOT NULL DEFAULT 'PENDING',
    "dedupeKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "replayedAt" TIMESTAMP(3),

    CONSTRAINT "DeadLetterEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DeadLetterEvent_tenantId_status_idx" ON "DeadLetterEvent"("tenantId", "status");

-- CreateIndex
CREATE INDEX "DeadLetterEvent_tenantId_topic_status_idx" ON "DeadLetterEvent"("tenantId", "topic", "status");

-- CreateIndex
CREATE INDEX "DeadLetterEvent_tenantId_createdAt_idx" ON "DeadLetterEvent"("tenantId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "DeadLetterEvent_tenantId_dedupeKey_key" ON "DeadLetterEvent"("tenantId", "dedupeKey");

