-- ============================================================================
-- Service depth: CSAT capture, omnichannel routing, article links
-- ============================================================================
--
-- Adds the four models the service slice was missing:
--
--   SupportQueue   an agent queue, with its assignment strategy and rotation
--                  cursor. A ticket now carries `queueId`.
--   RoutingRule    ordered channel/priority/tag matcher that picks a queue.
--                  Lowest `position` wins, first match stops evaluation.
--   CsatSurvey     one satisfaction survey per ticket resolution, keyed by an
--                  unguessable token so the customer-facing respond endpoint
--                  needs no login.
--   TicketArticle  the ticket side of a knowledge-base link. The article lives
--                  in knowledge-service's own database, so only its id is kept
--                  here and titles are hydrated over the internal API.
--
-- Tenant isolation: every table below carries `tenantId`, so the catalog-driven
-- policy migration (infrastructure/postgres/migrations/20261210120000) covers
-- them automatically the next time apply-rls.sh runs against this database.
--
-- The CHECK constraints at the end are the ones Prisma cannot express: a score
-- is only ever 1..5, and a queue capacity is a positive number. They are the
-- last line of defence if a future code path writes around the service layer.
-- ============================================================================

-- CreateEnum
CREATE TYPE "QueueStrategy" AS ENUM ('MANUAL', 'ROUND_ROBIN', 'LEAST_BUSY');

-- CreateEnum
CREATE TYPE "CsatStatus" AS ENUM ('PENDING', 'SENT', 'RESPONDED', 'EXPIRED', 'SKIPPED');

-- AlterTable
ALTER TABLE "Ticket" ADD COLUMN     "queueId" TEXT;

-- CreateTable
CREATE TABLE "SupportQueue" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "channel" "TicketChannel",
    "teamId" TEXT,
    "memberIds" TEXT[],
    "strategy" "QueueStrategy" NOT NULL DEFAULT 'ROUND_ROBIN',
    "capacity" INTEGER,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "position" INTEGER NOT NULL DEFAULT 0,
    "lastAssigneeId" TEXT,
    "lastAssignedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupportQueue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RoutingRule" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "channel" "TicketChannel",
    "priority" "TicketPriority",
    "supportLevel" "SupportLevel",
    "matchTags" TEXT[],
    "subjectContains" TEXT,
    "queueId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RoutingRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CsatSurvey" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "requesterEmail" TEXT,
    "status" "CsatStatus" NOT NULL DEFAULT 'PENDING',
    "score" INTEGER,
    "comment" TEXT,
    "sentAt" TIMESTAMP(3),
    "respondedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CsatSurvey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TicketArticle" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "articleId" TEXT NOT NULL,
    "linkedById" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TicketArticle_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SupportQueue_tenantId_active_idx" ON "SupportQueue"("tenantId", "active");

-- CreateIndex
CREATE INDEX "SupportQueue_tenantId_channel_idx" ON "SupportQueue"("tenantId", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "SupportQueue_id_tenantId_key" ON "SupportQueue"("id", "tenantId");

-- CreateIndex
CREATE INDEX "RoutingRule_tenantId_active_position_idx" ON "RoutingRule"("tenantId", "active", "position");

-- CreateIndex
CREATE UNIQUE INDEX "RoutingRule_id_tenantId_key" ON "RoutingRule"("id", "tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "CsatSurvey_token_key" ON "CsatSurvey"("token");

-- CreateIndex
CREATE INDEX "CsatSurvey_tenantId_status_idx" ON "CsatSurvey"("tenantId", "status");

-- CreateIndex
CREATE INDEX "CsatSurvey_tenantId_ticketId_idx" ON "CsatSurvey"("tenantId", "ticketId");

-- CreateIndex
CREATE INDEX "CsatSurvey_tenantId_respondedAt_idx" ON "CsatSurvey"("tenantId", "respondedAt");

-- CreateIndex
CREATE UNIQUE INDEX "CsatSurvey_id_tenantId_key" ON "CsatSurvey"("id", "tenantId");

-- CreateIndex
CREATE INDEX "TicketArticle_tenantId_ticketId_idx" ON "TicketArticle"("tenantId", "ticketId");

-- CreateIndex
CREATE INDEX "TicketArticle_tenantId_articleId_idx" ON "TicketArticle"("tenantId", "articleId");

-- CreateIndex
CREATE UNIQUE INDEX "TicketArticle_tenantId_ticketId_articleId_key" ON "TicketArticle"("tenantId", "ticketId", "articleId");

-- CreateIndex
CREATE INDEX "Ticket_tenantId_queueId_idx" ON "Ticket"("tenantId", "queueId");

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_queueId_fkey" FOREIGN KEY ("queueId") REFERENCES "SupportQueue"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoutingRule" ADD CONSTRAINT "RoutingRule_queueId_fkey" FOREIGN KEY ("queueId") REFERENCES "SupportQueue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CsatSurvey" ADD CONSTRAINT "CsatSurvey_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TicketArticle" ADD CONSTRAINT "TicketArticle_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Domain constraints Prisma cannot express.
ALTER TABLE "CsatSurvey" ADD CONSTRAINT "CsatSurvey_score_range" CHECK ("score" IS NULL OR ("score" >= 1 AND "score" <= 5));
ALTER TABLE "CsatSurvey" ADD CONSTRAINT "CsatSurvey_responded_has_score" CHECK ("status" <> 'RESPONDED' OR "score" IS NOT NULL);
ALTER TABLE "SupportQueue" ADD CONSTRAINT "SupportQueue_capacity_positive" CHECK ("capacity" IS NULL OR "capacity" > 0);

-- ============================================================================
-- Tenant isolation for the tables this migration adds
-- ============================================================================
--
-- The platform-wide RLS migration (infrastructure/postgres/migrations/
-- 20261210120000_tenant_isolation_rls.sql) derives its table list from the
-- catalog and is idempotent, so it covers these tables on its next run. That
-- makes isolation depend on deploy ORDER: run the RLS migration first and these
-- four tables sit unprotected until it runs again. On a launch morning that is
-- exactly the assumption that breaks, so the policy is created here too.
--
-- Both directions are safe:
--   * this migration alone         -> four tables enabled, one policy each
--   * this migration then the RLS one -> that migration DROPs and re-creates the
--     same policy, so there is still exactly one per table, never two
--
-- The helper functions and the policy expression below are byte-identical to
-- the ones in the RLS migration on purpose: the two must not diverge, because a
-- table's isolation would then depend on which migration ran last. They are
-- CREATE OR REPLACE, so either order converges on the same definitions. If you
-- change one, change both.
--
-- Why the helpers are defined here at all: a service migration cannot assume an
-- infrastructure migration has already run on the database, and CREATE POLICY
-- needs the functions to exist.
-- ============================================================================

CREATE OR REPLACE FUNCTION nexus_current_tenant() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '')
$$;

CREATE OR REPLACE FUNCTION nexus_cross_tenant() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.cross_tenant', true), 'off') IN ('on', 'true', '1')
$$;

-- Postgres has no CREATE POLICY IF NOT EXISTS, so check pg_policies first.
DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['SupportQueue', 'RoutingRule', 'CsatSurvey', 'TicketArticle']
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = current_schema()
        AND tablename = target
        AND policyname = 'tenant_isolation'
    ) THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON %I '
        'USING (nexus_cross_tenant() OR "tenantId" = nexus_current_tenant()) '
        'WITH CHECK (nexus_cross_tenant() OR "tenantId" = nexus_current_tenant())',
        target
      );
      RAISE NOTICE 'tenant isolation: policy created on %', target;
    ELSE
      RAISE NOTICE 'tenant isolation: policy already present on %, left untouched', target;
    END IF;
  END LOOP;
END $$;
