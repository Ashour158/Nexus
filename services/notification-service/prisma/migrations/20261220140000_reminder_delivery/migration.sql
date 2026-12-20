CREATE TABLE "ReminderSchedule" (
  "tenantId" text NOT NULL, source text NOT NULL, "sourceId" text NOT NULL,
  "reminderKey" text NOT NULL, version bigint NOT NULL,
  "userId" text, "dueAt" timestamp(3), variables jsonb NOT NULL DEFAULT '{}',
  "actionUrl" text, "nextCheck" timestamp(3), "lastSentAt" timestamp(3),
  PRIMARY KEY ("tenantId", source, "sourceId", "reminderKey")
);
CREATE INDEX "ReminderSchedule_tenantId_nextCheck_idx" ON "ReminderSchedule" ("tenantId", "nextCheck");
