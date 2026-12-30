ALTER TABLE "ReportSchedule" ADD COLUMN IF NOT EXISTS "lastError" TEXT;
ALTER TABLE "DefinitionReportSchedule" ADD COLUMN IF NOT EXISTS "lastError" TEXT;
