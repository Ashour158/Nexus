-- ============================================================================
-- Enrichment job provenance
-- ============================================================================
--
-- An enrichment run used to record only the fields it wrote. That answers "what
-- changed" but not "what did it refuse to change, and why", which is the question
-- a support lead asks when a restricted field stays blank (or when they need to
-- know a vendor value is sitting in a column).
--
--   previousValues  field -> value before the run (null when it was empty)
--   skippedFields   [{ field, reason }] for every field deliberately not written
--
-- Additive and idempotent: existing rows get the empty defaults, which is the
-- honest reading of a job that ran before this column existed.
-- ============================================================================

ALTER TABLE "EnrichmentJob" ADD COLUMN IF NOT EXISTS "previousValues" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "EnrichmentJob" ADD COLUMN IF NOT EXISTS "skippedFields" JSONB NOT NULL DEFAULT '[]';

-- "What did enrichment do to this record" is a per-entity read.
CREATE INDEX IF NOT EXISTS "EnrichmentJob_tenant_entity_created_idx"
  ON "EnrichmentJob" ("tenantId", "entityType", "entityId", "createdAt" DESC);
