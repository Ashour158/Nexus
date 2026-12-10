-- Shared inbox (assignment, ownership, presence), email templates, and calendar
-- sync (connections + events attached to CRM records).
-- Index names are pinned to match the map: values in schema.prisma so a later
-- `prisma migrate dev` produces no rename drift.

CREATE TABLE "EmailThread" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "providerThreadId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "snippet" TEXT NOT NULL DEFAULT '',
    "lastMessageAt" TIMESTAMP(3) NOT NULL,
    "messageCount" INTEGER NOT NULL DEFAULT 0,
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "assigneeId" TEXT,
    "assignedAt" TIMESTAMP(3),
    "assignedBy" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "priority" TEXT NOT NULL DEFAULT 'NORMAL',
    "contactId" TEXT,
    "dealId" TEXT,
    "accountId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "EmailThread_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ThreadPresence" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'viewing',
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ThreadPresence_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "EmailTemplate" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'general',
    "variables" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "EmailTemplate_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CalendarConnection" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'google',
    "calendarId" TEXT NOT NULL DEFAULT 'primary',
    "email" TEXT,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "tokenExpiry" TIMESTAMP(3),
    "syncToken" TEXT,
    "syncEnabled" BOOLEAN NOT NULL DEFAULT true,
    "lastSyncAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CalendarConnection_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CalendarEvent" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "calendarId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "iCalUid" TEXT,
    "subject" TEXT NOT NULL,
    "description" TEXT,
    "location" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "allDay" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'CONFIRMED',
    "organizer" TEXT,
    "attendees" JSONB NOT NULL DEFAULT '[]',
    "dealId" TEXT,
    "contactId" TEXT,
    "accountId" TEXT,
    "activityId" TEXT,
    "source" TEXT NOT NULL DEFAULT 'provider',
    "externalUpdatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CalendarEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EmailThread_tenantId_userId_provider_providerThreadId_key" ON "EmailThread"("tenantId", "userId", "provider", "providerThreadId");
CREATE INDEX "email_thread_tenant_assignee_status_idx" ON "EmailThread"("tenantId", "assigneeId", "status");
CREATE INDEX "email_thread_tenant_last_message_idx" ON "EmailThread"("tenantId", "lastMessageAt");
CREATE INDEX "email_thread_tenant_deal_idx" ON "EmailThread"("tenantId", "dealId");

CREATE UNIQUE INDEX "ThreadPresence_threadId_userId_key" ON "ThreadPresence"("threadId", "userId");
CREATE INDEX "thread_presence_tenant_thread_seen_idx" ON "ThreadPresence"("tenantId", "threadId", "lastSeenAt");

CREATE UNIQUE INDEX "EmailTemplate_tenantId_name_key" ON "EmailTemplate"("tenantId", "name");
CREATE INDEX "email_template_tenant_active_idx" ON "EmailTemplate"("tenantId", "isActive");

CREATE UNIQUE INDEX "CalendarConnection_tenantId_userId_provider_calendarId_key" ON "CalendarConnection"("tenantId", "userId", "provider", "calendarId");
CREATE INDEX "calendar_connection_tenant_sync_idx" ON "CalendarConnection"("tenantId", "syncEnabled");

CREATE UNIQUE INDEX "CalendarEvent_tenantId_provider_calendarId_externalId_key" ON "CalendarEvent"("tenantId", "provider", "calendarId", "externalId");
CREATE INDEX "calendar_event_tenant_window_idx" ON "CalendarEvent"("tenantId", "startsAt", "endsAt");
CREATE INDEX "calendar_event_tenant_deal_idx" ON "CalendarEvent"("tenantId", "dealId", "startsAt");
CREATE INDEX "calendar_event_tenant_contact_idx" ON "CalendarEvent"("tenantId", "contactId", "startsAt");
CREATE INDEX "calendar_event_tenant_user_idx" ON "CalendarEvent"("tenantId", "userId", "startsAt");
CREATE INDEX "calendar_event_tenant_activity_idx" ON "CalendarEvent"("tenantId", "activityId", "startsAt");
