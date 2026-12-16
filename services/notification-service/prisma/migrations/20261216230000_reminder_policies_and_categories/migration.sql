-- CreateTable
CREATE TABLE "ReminderPolicy" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "reminderKey" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "channels" TEXT[] DEFAULT ARRAY['IN_APP', 'EMAIL']::TEXT[],
    "leadTimeMinutes" INTEGER NOT NULL DEFAULT 60,
    "repeatMinutes" INTEGER,
    "quietHoursStart" TEXT,
    "quietHoursEnd" TEXT,
    "templateId" TEXT,
    "customSubject" TEXT,
    "customMessage" TEXT,
    "updatedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReminderPolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationCategoryPreference" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "channel" "NotificationChannel" NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NotificationCategoryPreference_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReminderPolicy_tenantId_reminderKey_key" ON "ReminderPolicy"("tenantId", "reminderKey");

-- CreateIndex
CREATE UNIQUE INDEX "ReminderPolicy_id_tenantId_key" ON "ReminderPolicy"("id", "tenantId");

-- CreateIndex
CREATE INDEX "ReminderPolicy_tenantId_enabled_idx" ON "ReminderPolicy"("tenantId", "enabled");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationCategoryPreference_tenantId_userId_category_channel_key" ON "NotificationCategoryPreference"("tenantId", "userId", "category", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationCategoryPreference_id_tenantId_key" ON "NotificationCategoryPreference"("id", "tenantId");

-- CreateIndex
CREATE INDEX "NotificationCategoryPreference_tenantId_userId_idx" ON "NotificationCategoryPreference"("tenantId", "userId");
