-- ============================================================================
-- Knowledge base: searchable text, and the index that makes it fast
-- ============================================================================
--
-- Article search runs over an expression index rather than a stored tsvector
-- column. Why: the expression is derived from the same columns the writer
-- touches, so there is no trigger or generated column to keep in sync, and the
-- exact same SQL can be applied to a database built by `prisma db push` (used by
-- the test harness) or by `prisma migrate deploy` (used in production).
--
-- Config 'simple' (lowercase + tokenise, no stemming) is deliberate: this
-- product is Arabic-first, and a stemmer tuned for English would silently drop
-- Arabic terms. 'simple' behaves the same way for every script.
--
-- `tags` is deliberately NOT part of this expression. `array_to_string()` is
-- STABLE, not IMMUTABLE, so Postgres refuses it inside an index expression
-- ("functions in index expression must be marked IMMUTABLE"). Tag-only matches
-- are served by the substring fallback in searchArticles(), which reads tags
-- directly. Anything added here must be immutable.
--
-- The query in knowledge.service.ts repeats this expression verbatim. Postgres
-- only uses an expression index when the expression matches exactly, so if you
-- change one, change both.
-- ============================================================================

CREATE INDEX IF NOT EXISTS "KbArticle_search_idx"
  ON "KbArticle"
  USING GIN (
    to_tsvector(
      'simple',
      coalesce("title", '') || ' ' || coalesce("body", '')
    )
  );

-- Listing and searching a tenant's published articles, newest first.
CREATE INDEX IF NOT EXISTS "KbArticle_tenant_status_updated_idx"
  ON "KbArticle" ("tenantId", "status", "updatedAt" DESC);

-- Category-scoped listing and the category tree's article counts.
CREATE INDEX IF NOT EXISTS "KbArticle_tenant_category_idx"
  ON "KbArticle" ("tenantId", "categoryId");
