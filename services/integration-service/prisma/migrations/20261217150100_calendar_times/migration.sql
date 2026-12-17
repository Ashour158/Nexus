-- Existing sync timestamps are not appointment times. Populate on provider refresh.
ALTER TABLE "SyncedCalendarEvent"
  ADD COLUMN "userId" TEXT,
  ADD COLUMN "startAt" TIMESTAMP(3),
  ADD COLUMN "endAt" TIMESTAMP(3),
  ADD COLUMN "summary" TEXT,
  ADD COLUMN "dealId" TEXT,
  ADD COLUMN "eventType" TEXT,
  ADD COLUMN "reminderMinutes" INTEGER;
CREATE INDEX "SyncedCalendarEvent_tenantId_userId_startAt_idx" ON "SyncedCalendarEvent" ("tenantId","userId","startAt");
