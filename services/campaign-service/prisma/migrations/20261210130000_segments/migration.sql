-- Segmentation: a saved query over one module, the membership it last resolved,
-- and a record of each evaluation.

CREATE TYPE "SegmentModule" AS ENUM ('CONTACT', 'ACCOUNT', 'DEAL');
CREATE TYPE "SegmentMatch" AS ENUM ('ALL', 'ANY');
CREATE TYPE "SegmentStatus" AS ENUM ('DRAFT', 'ACTIVE', 'ARCHIVED');

CREATE TABLE "Segment" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "module" "SegmentModule" NOT NULL,
    "match" "SegmentMatch" NOT NULL DEFAULT 'ALL',
    "definition" JSONB NOT NULL,
    "status" "SegmentStatus" NOT NULL DEFAULT 'DRAFT',
    "lastEvaluatedAt" TIMESTAMP(3),
    "lastMemberCount" INTEGER NOT NULL DEFAULT 0,
    "ownerId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    CONSTRAINT "Segment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SegmentMember" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "segmentId" TEXT NOT NULL,
    "module" "SegmentModule" NOT NULL,
    "entityId" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL DEFAULT '{}',
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SegmentMember_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SegmentEvaluation" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "segmentId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "candidates" INTEGER NOT NULL DEFAULT 0,
    "matched" INTEGER NOT NULL DEFAULT 0,
    "added" INTEGER NOT NULL DEFAULT 0,
    "removed" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "durationMs" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "SegmentEvaluation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Segment_id_tenantId_key" ON "Segment"("id", "tenantId");
CREATE INDEX "Segment_tenantId_module_idx" ON "Segment"("tenantId", "module");
CREATE INDEX "Segment_tenantId_status_idx" ON "Segment"("tenantId", "status");
CREATE INDEX "Segment_tenantId_ownerId_idx" ON "Segment"("tenantId", "ownerId");

CREATE UNIQUE INDEX "SegmentMember_tenantId_segmentId_entityId_key" ON "SegmentMember"("tenantId", "segmentId", "entityId");
CREATE INDEX "SegmentMember_tenantId_segmentId_idx" ON "SegmentMember"("tenantId", "segmentId");
CREATE INDEX "SegmentMember_tenantId_module_entityId_idx" ON "SegmentMember"("tenantId", "module", "entityId");

CREATE INDEX "SegmentEvaluation_tenantId_segmentId_startedAt_idx" ON "SegmentEvaluation"("tenantId", "segmentId", "startedAt");

ALTER TABLE "SegmentMember" ADD CONSTRAINT "SegmentMember_segmentId_fkey" FOREIGN KEY ("segmentId") REFERENCES "Segment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SegmentEvaluation" ADD CONSTRAINT "SegmentEvaluation_segmentId_fkey" FOREIGN KEY ("segmentId") REFERENCES "Segment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
