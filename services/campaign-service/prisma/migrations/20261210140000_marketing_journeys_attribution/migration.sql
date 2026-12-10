-- Marketing execution: journeys that hand their audience to the workflow engine,
-- and the revenue a campaign is credited with.

CREATE TYPE "JourneyState" AS ENUM ('DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED');

CREATE TABLE "MarketingJourney" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "campaignId" TEXT NOT NULL,
    "workflowJourneyId" TEXT NOT NULL,
    "segmentId" TEXT,
    "status" "JourneyState" NOT NULL DEFAULT 'DRAFT',
    "lastLaunchedAt" TIMESTAMP(3),
    "enrolledCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MarketingJourney_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MarketingJourneyEnrollment" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "journeyId" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "enrollmentId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "error" TEXT,
    "enrolledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MarketingJourneyEnrollment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CampaignAttribution" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "dealId" TEXT NOT NULL,
    "contactId" TEXT,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "model" TEXT NOT NULL DEFAULT 'LAST_TOUCH',
    "source" TEXT NOT NULL DEFAULT 'deal.won',
    "attributedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CampaignAttribution_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MarketingJourney_id_tenantId_key" ON "MarketingJourney"("id", "tenantId");
CREATE INDEX "MarketingJourney_tenantId_status_idx" ON "MarketingJourney"("tenantId", "status");
CREATE INDEX "MarketingJourney_tenantId_campaignId_idx" ON "MarketingJourney"("tenantId", "campaignId");

CREATE UNIQUE INDEX "MarketingJourneyEnrollment_tenantId_journeyId_entityId_key" ON "MarketingJourneyEnrollment"("tenantId", "journeyId", "entityId");
CREATE INDEX "MarketingJourneyEnrollment_tenantId_journeyId_idx" ON "MarketingJourneyEnrollment"("tenantId", "journeyId");
CREATE INDEX "MarketingJourneyEnrollment_tenantId_status_idx" ON "MarketingJourneyEnrollment"("tenantId", "status");

CREATE UNIQUE INDEX "CampaignAttribution_tenantId_campaignId_dealId_key" ON "CampaignAttribution"("tenantId", "campaignId", "dealId");
CREATE INDEX "CampaignAttribution_tenantId_campaignId_idx" ON "CampaignAttribution"("tenantId", "campaignId");
CREATE INDEX "CampaignAttribution_tenantId_dealId_idx" ON "CampaignAttribution"("tenantId", "dealId");

ALTER TABLE "MarketingJourneyEnrollment" ADD CONSTRAINT "MarketingJourneyEnrollment_journeyId_fkey" FOREIGN KEY ("journeyId") REFERENCES "MarketingJourney"("id") ON DELETE CASCADE ON UPDATE CASCADE;
