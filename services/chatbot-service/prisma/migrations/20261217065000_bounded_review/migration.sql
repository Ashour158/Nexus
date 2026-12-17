ALTER TABLE "AgentAutonomyPolicy"
  ADD COLUMN IF NOT EXISTS "currency" TEXT,
  ADD COLUMN IF NOT EXISTS "reviewerId" TEXT;

-- Legacy permissions were not explicit. Retain the allow-list as a draft.
UPDATE "AgentAutonomyPolicy" SET "autonomyLevel" = 'PROPOSE_APPROVE'
 WHERE "autonomyLevel" IN ('AUTO_BOUNDED', 'AUTONOMOUS')
   AND ("reviewerId" IS NULL OR "currency" IS NULL);
