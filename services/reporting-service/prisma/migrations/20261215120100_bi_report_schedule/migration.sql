-- CreateTable
CREATE TABLE "BiReportSchedule" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "reportId" TEXT NOT NULL,
    "cron" TEXT NOT NULL,
    "format" TEXT NOT NULL DEFAULT 'csv',
    "recipients" TEXT[],
    "subject" TEXT,
    "lastRunAt" TIMESTAMP(3),
    "nextRunAt" TIMESTAMP(3),
    "lastError" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BiReportSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Annotation" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "anchor" JSONB,
    "parentId" TEXT,
    "authorId" TEXT NOT NULL,
    "authorName" TEXT,
    "body" TEXT NOT NULL,
    "mentions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "resolved" BOOLEAN NOT NULL DEFAULT false,
    "resolvedAt" TIMESTAMP(3),
    "resolvedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Annotation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DataLink" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "fromType" TEXT NOT NULL,
    "fromId" TEXT NOT NULL,
    "toType" TEXT NOT NULL,
    "toId" TEXT NOT NULL,
    "relation" TEXT NOT NULL DEFAULT 'related',
    "label" TEXT,
    "note" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DataLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BiReportSchedule_tenantId_idx" ON "BiReportSchedule"("tenantId");

-- CreateIndex
CREATE INDEX "BiReportSchedule_tenantId_isActive_nextRunAt_idx" ON "BiReportSchedule"("tenantId", "isActive", "nextRunAt");

-- CreateIndex
CREATE INDEX "BiReportSchedule_isActive_nextRunAt_idx" ON "BiReportSchedule"("isActive", "nextRunAt");

-- CreateIndex
CREATE UNIQUE INDEX "BiReportSchedule_id_tenantId_key" ON "BiReportSchedule"("id", "tenantId");

-- CreateIndex
CREATE INDEX "Annotation_tenantId_targetType_targetId_idx" ON "Annotation"("tenantId", "targetType", "targetId");

-- CreateIndex
CREATE INDEX "Annotation_tenantId_authorId_idx" ON "Annotation"("tenantId", "authorId");

-- CreateIndex
CREATE INDEX "Annotation_parentId_idx" ON "Annotation"("parentId");

-- CreateIndex
CREATE UNIQUE INDEX "Annotation_id_tenantId_key" ON "Annotation"("id", "tenantId");

-- CreateIndex
CREATE INDEX "DataLink_tenantId_fromType_fromId_idx" ON "DataLink"("tenantId", "fromType", "fromId");

-- CreateIndex
CREATE INDEX "DataLink_tenantId_toType_toId_idx" ON "DataLink"("tenantId", "toType", "toId");

-- CreateIndex
CREATE UNIQUE INDEX "DataLink_tenantId_fromType_fromId_toType_toId_relation_key" ON "DataLink"("tenantId", "fromType", "fromId", "toType", "toId", "relation");

-- CreateIndex
CREATE UNIQUE INDEX "DataLink_id_tenantId_key" ON "DataLink"("id", "tenantId");

-- AddForeignKey
ALTER TABLE "BiReportSchedule" ADD CONSTRAINT "BiReportSchedule_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "BiSavedReport"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Annotation" ADD CONSTRAINT "Annotation_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Annotation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

