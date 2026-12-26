-- Existing dashboards stay unscheduled. Keep the existing table policies.
ALTER TABLE "BiDashboard"
  ADD COLUMN "scheduleCron" TEXT,
  ADD COLUMN "scheduleEmail" TEXT,
  ADD COLUMN "nextRunAt" TIMESTAMP(3),
  ADD COLUMN "lastRunAt" TIMESTAMP(3),
  ADD COLUMN "lastRunError" TEXT,
  ADD COLUMN "lastRunWidgets" INTEGER;

CREATE INDEX "BiDashboard_tenantId_nextRunAt_idx" ON "BiDashboard"("tenantId", "nextRunAt");
