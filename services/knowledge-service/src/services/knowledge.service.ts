import type { KnowledgePrisma } from '../prisma.js';
import type { NexusProducer } from '@nexus/kafka';

function slugify(value: string): string {
  return value.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// Local topic + event contract expected by search-service's indexer consumer
// (search-service/src/indexes/kb-articles.index.ts). The shared @nexus/kafka
// TOPICS map has no knowledge topic yet, so the literal is declared here.
// `publish()` accepts a raw string topic, so this is safe and additive.
const KB_ARTICLES_TOPIC = 'nexus.knowledge.articles';

type KbArticleRecord = {
  id: string;
  tenantId: string;
  categoryId: string | null;
  title: string;
  slug: string;
  body: string;
  tags: string[];
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  dealStages: string[];
  viewCount: number;
  [key: string]: unknown;
};

// Only the authorized detail view returns file contents.
const summaryFields = {
  id: true, tenantId: true, title: true, slug: true, body: true, authorId: true,
  categoryId: true, tags: true, dealStages: true, status: true, version: true,
  viewCount: true, helpfulCount: true, notHelpfulCount: true,
  createdAt: true, updatedAt: true, publishedAt: true,
} as const;

export function createKnowledgeService(prisma: KnowledgePrisma, producer?: NexusProducer) {
  /**
   * Fire-and-forget index event for search-service. Guarded so a Kafka hiccup
   * can never fail the write that triggered it. Payload carries the fields the
   * kb_articles Meilisearch index needs (id/title/body/slug/status/dealStages/tags).
   */
  function emitIndexEvent(type: string, article: KbArticleRecord): void {
    if (!producer) return;
    if (article.status !== 'PUBLISHED') {
      // Unpublishing removes the searchable document without disclosing its replacement.
      emitDeleteEvent(article.tenantId, article.id);
      return;
    }
    try {
      const payload = {
        id: article.id,
        articleId: article.id,
        tenantId: article.tenantId,
        categoryId: article.categoryId,
        title: article.title,
        slug: article.slug,
        body: article.body,
        tags: article.tags,
        status: article.status,
        dealStages: article.dealStages,
        viewCount: article.viewCount,
      };
      void producer
        .publish(KB_ARTICLES_TOPIC, { type, tenantId: article.tenantId, payload })
        .catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.warn(`[knowledge-service] failed to emit '${type}':`, err instanceof Error ? err.message : err);
        });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[knowledge-service] failed to build/emit '${type}':`, err instanceof Error ? err.message : err);
    }
  }

  function emitDeleteEvent(tenantId: string, id: string): void {
    if (!producer) return;
    try {
      void producer
        .publish(KB_ARTICLES_TOPIC, { type: 'kb.article.deleted', tenantId, payload: { id, articleId: id } })
        .catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.warn('[knowledge-service] failed to emit \'kb.article.deleted\':', err instanceof Error ? err.message : err);
        });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[knowledge-service] failed to emit \'kb.article.deleted\':', err instanceof Error ? err.message : err);
    }
  }

  return {
    async listCategories(tenantId: string) {
      const categories = await prisma.kbCategory.findMany({
        where: { tenantId },
        orderBy: [{ position: 'asc' }, { name: 'asc' }],
      });
      return categories.map((category) => ({
        ...category,
        children: categories.filter((c) => c.parentCategoryId === category.id),
      }));
    },

    async createCategory(tenantId: string, input: { name: string; icon?: string; parentCategoryId?: string; position?: number }) {
      return prisma.kbCategory.create({
        data: { tenantId, name: input.name, icon: input.icon ?? null, parentCategoryId: input.parentCategoryId ?? null, position: input.position ?? 0 },
      });
    },

    async listArticles(tenantId: string, filters: { categoryId?: string; status?: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED'; tags?: string[]; search?: string }) {
      return prisma.kbArticle.findMany({
        where: {
          tenantId,
          categoryId: filters.categoryId,
          status: filters.status ?? 'PUBLISHED',
          tags: filters.tags?.length ? { hasSome: filters.tags } : undefined,
          OR: filters.search
            ? [
                { title: { contains: filters.search, mode: 'insensitive' } },
                { body: { contains: filters.search, mode: 'insensitive' } },
              ]
            : undefined,
        },
        select: { ...summaryFields, category: true },
        orderBy: { updatedAt: 'desc' },
      });
    },

    async getArticle(tenantId: string, id: string, editorial = false) {
      return prisma.kbArticle.findFirst({ where: { tenantId, id, status: editorial ? undefined : 'PUBLISHED' }, include: { category: true } });
    },

    async createArticle(tenantId: string, authorId: string, input: { title: string; slug?: string; body: string; attachments?: { name: string; content: string }[]; categoryId?: string | null; tags?: string[]; status?: 'DRAFT' | 'PUBLISHED'; dealStages?: string[] }) {
      const status = input.status ?? 'DRAFT';
      const created = await prisma.kbArticle.create({
        data: {
          tenantId,
          authorId,
          title: input.title,
          slug: input.slug ?? slugify(input.title),
          body: input.body,
          attachments: input.attachments ?? [],
          categoryId: input.categoryId ?? null,
          tags: input.tags ?? [],
          status,
          publishedAt: status === 'PUBLISHED' ? new Date() : null,
          dealStages: input.dealStages ?? [],
        },
      });
      emitIndexEvent(status === 'PUBLISHED' ? 'kb.article.published' : 'kb.article.created', created as KbArticleRecord);
      return created;
    },

    async updateArticle(tenantId: string, id: string, input: Partial<{ title: string; slug: string; body: string; categoryId: string | null; tags: string[]; status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED'; dealStages: string[] }>) {
      const article = await prisma.kbArticle.findFirst({ where: { tenantId, id } });
      if (!article) return null;
      // If a status transition to PUBLISHED is requested here, stamp publishedAt
      // on first publish (idempotent — don't overwrite an existing timestamp).
      const publishedAt =
        input.status === 'PUBLISHED' && !article.publishedAt ? new Date() : undefined;
      const updated = await prisma.kbArticle.update({
        where: { id },
        data: { ...input, ...(publishedAt ? { publishedAt } : {}), version: { increment: 1 } },
      });
      const type =
        input.status === 'PUBLISHED'
          ? 'kb.article.published'
          : input.status === 'ARCHIVED'
            ? 'kb.article.archived'
            : 'kb.article.updated';
      emitIndexEvent(type, updated as KbArticleRecord);
      return updated;
    },

    /**
     * Publish transition guard: only DRAFT/ARCHIVED articles can be (re)published.
     * Republishing an already-PUBLISHED article is a no-op that returns it as-is.
     * Sets publishedAt on first publish. Emits `kb.article.published`.
     */
    async publishArticle(tenantId: string, id: string) {
      const article = await prisma.kbArticle.findFirst({ where: { tenantId, id } });
      if (!article) return null;
      if (article.status === 'PUBLISHED') return article;
      const published = await prisma.kbArticle.update({
        where: { id },
        data: {
          status: 'PUBLISHED',
          publishedAt: article.publishedAt ?? new Date(),
          version: { increment: 1 },
        },
      });
      emitIndexEvent('kb.article.published', published as KbArticleRecord);
      return published;
    },

    /** Archive transition. Idempotent. Emits `kb.article.archived`. */
    async archiveArticle(tenantId: string, id: string) {
      const article = await prisma.kbArticle.findFirst({ where: { tenantId, id } });
      if (!article) return null;
      if (article.status === 'ARCHIVED') return article;
      const archived = await prisma.kbArticle.update({
        where: { id },
        data: { status: 'ARCHIVED', version: { increment: 1 } },
      });
      emitIndexEvent('kb.article.archived', archived as KbArticleRecord);
      return archived;
    },

    /** Delete an article and emit `kb.article.deleted` so search drops it. */
    async deleteArticle(tenantId: string, id: string) {
      const article = await prisma.kbArticle.findFirst({ where: { tenantId, id } });
      if (!article) return null;
      await prisma.kbArticle.delete({ where: { id } });
      emitDeleteEvent(tenantId, id);
      return { id };
    },

    async recordView(articleId: string, viewedBy: string, dealStage: string | undefined, tenantId: string) {
      return prisma.$transaction(async (tx) => {
        const changed = await tx.kbArticle.updateMany({
          where: { id: articleId, tenantId, status: 'PUBLISHED' }, data: { viewCount: { increment: 1 } },
        });
        if (!changed.count) return null;
        await tx.kbView.create({ data: { articleId, viewedBy, dealStage: dealStage ?? null } });
        return { id: articleId };
      });
    },

    /**
     * Atomically bump the helpful / not-helpful counters. Scoped by tenant so a
     * caller cannot vote on another tenant's article. Returns null if not found.
     */
    async recordHelpful(tenantId: string, id: string, helpful: boolean) {
      const article = await prisma.kbArticle.findFirst({ where: { tenantId, id, status: 'PUBLISHED' }, select: { id: true } });
      if (!article) return null;
      return prisma.kbArticle.update({
        where: { id },
        data: helpful ? { helpfulCount: { increment: 1 } } : { notHelpfulCount: { increment: 1 } },
        select: { id: true, helpfulCount: true, notHelpfulCount: true },
      });
    },

    async getArticlesForStage(tenantId: string, stageId: string) {
      return prisma.kbArticle.findMany({
        where: { tenantId, status: 'PUBLISHED', dealStages: { has: stageId } },
        select: summaryFields,
        orderBy: { viewCount: 'desc' },
        take: 10,
      });
    },

    async getTopArticles(tenantId: string, limit: number) {
      return prisma.kbArticle.findMany({
        where: { tenantId, status: 'PUBLISHED' },
        select: summaryFields,
        orderBy: { viewCount: 'desc' },
        take: limit,
      });
    },

    /**
     * Full-text article search.
     *
     * Postgres ranks title+body+tags with `websearch_to_tsquery` (so an agent can
     * type `smtp password -outlook` and get what they mean), and falls back to a
     * substring scan when the tsquery finds nothing. The fallback matters in
     * practice: partial words ("passw") and Arabic prefixes do not tokenise the
     * way an English full-text index expects, and a knowledge base that returns
     * an empty page for a near-miss is worse than a slower query.
     *
     * Tenant scoping is explicit in the SQL: `$queryRaw` bypasses the Prisma
     * tenant extension, so every statement here pins `tenantId` itself.
     */
    async searchArticles(
      tenantId: string,
      params: {
        q: string;
        categoryId?: string | null;
        status?: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
        limit?: number;
        offset?: number;
      }
    ) {
      const q = params.q.trim();
      const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
      const offset = Math.max(params.offset ?? 0, 0);
      const status = params.status ?? 'PUBLISHED';
      const categoryId = params.categoryId ?? null;

      if (q.length === 0) {
        return { data: [], total: 0, mode: 'empty' as const, query: q };
      }

      // Full-text covers title + body only: `array_to_string(tags, ...)` is
      // STABLE, so it cannot appear in the expression index that makes this
      // query fast (see the 20261211090100_kb_search migration). A tag-only
      // match therefore arrives through the substring fallback below, which
      // reads tags directly.
      const fullText = await prisma.$queryRaw<
        Array<{
          id: string;
          rank: number;
          snippet: string | null;
          title: string;
          slug: string;
          categoryId: string | null;
          tags: string[];
          updatedAt: Date;
        }>
      >`
        SELECT a."id" AS id,
               ts_rank_cd(
                 to_tsvector('simple', coalesce(a."title", '') || ' ' || coalesce(a."body", '')),
                 websearch_to_tsquery('simple', ${q})
               ) AS rank,
               ts_headline('simple', a."body", websearch_to_tsquery('simple', ${q}),
                           'MaxWords=28, MinWords=8, StartSel=**, StopSel=**') AS snippet,
               a."title" AS title,
               a."slug" AS slug,
               a."categoryId" AS "categoryId",
               a."tags" AS tags,
               a."updatedAt" AS "updatedAt"
        FROM "KbArticle" a
        WHERE a."tenantId" = ${tenantId}
          AND a."status"::text = ${status}
          AND (${categoryId}::text IS NULL OR a."categoryId" = ${categoryId})
          AND to_tsvector('simple', coalesce(a."title", '') || ' ' || coalesce(a."body", ''))
              @@ websearch_to_tsquery('simple', ${q})
        ORDER BY rank DESC, a."updatedAt" DESC
        LIMIT ${limit} OFFSET ${offset}
      `;

      if (fullText.length > 0) {
        return { data: fullText, total: fullText.length, mode: 'fulltext' as const, query: q };
      }

      const needle = `%${q.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`;
      const substring = await prisma.$queryRaw<
        Array<{
          id: string;
          rank: number;
          snippet: string | null;
          title: string;
          slug: string;
          categoryId: string | null;
          tags: string[];
          updatedAt: Date;
        }>
      >`
        SELECT a."id" AS id,
               0::float8 AS rank,
               left(a."body", 240) AS snippet,
               a."title" AS title,
               a."slug" AS slug,
               a."categoryId" AS "categoryId",
               a."tags" AS tags,
               a."updatedAt" AS "updatedAt"
        FROM "KbArticle" a
        WHERE a."tenantId" = ${tenantId}
          AND a."status"::text = ${status}
          AND (${categoryId}::text IS NULL OR a."categoryId" = ${categoryId})
          AND (
            a."title" ILIKE ${needle}
            OR a."body" ILIKE ${needle}
            OR array_to_string(a."tags", ' ') ILIKE ${needle}
          )
        ORDER BY a."updatedAt" DESC
        LIMIT ${limit} OFFSET ${offset}
      `;

      return { data: substring, total: substring.length, mode: 'substring' as const, query: q };
    },

    /** Category tree with the article counts a browser needs in one call. */
    async categoryTree(tenantId: string) {
      const [categories, counts] = await Promise.all([
        prisma.kbCategory.findMany({
          where: { tenantId },
          orderBy: [{ position: 'asc' }, { name: 'asc' }],
        }),
        prisma.kbArticle.groupBy({
          by: ['categoryId'],
          where: { tenantId, status: 'PUBLISHED' },
          _count: { _all: true },
        }),
      ]);
      const countByCategory = new Map<string, number>();
      for (const row of counts) {
        if (row.categoryId) countByCategory.set(row.categoryId, row._count._all);
      }
      const byId = new Map(
        categories.map((category) => [
          category.id,
          {
            id: category.id,
            name: category.name,
            icon: category.icon,
            position: category.position,
            parentCategoryId: category.parentCategoryId,
            articleCount: countByCategory.get(category.id) ?? 0,
            children: [] as unknown[],
          },
        ])
      );
      const roots: unknown[] = [];
      for (const node of byId.values()) {
        const parent = node.parentCategoryId ? byId.get(node.parentCategoryId) : null;
        if (parent) parent.children.push(node);
        else roots.push(node);
      }
      return roots;
    },

    /** Articles inside one category (and, optionally, its children). */
    async listByCategory(
      tenantId: string,
      categoryId: string,
      options: { includeChildren?: boolean; status?: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED'; limit?: number } = {}
    ) {
      const category = await prisma.kbCategory.findFirst({ where: { tenantId, id: categoryId } });
      if (!category) return null;
      let categoryIds = [categoryId];
      if (options.includeChildren) {
        const children = await prisma.kbCategory.findMany({
          where: { tenantId, parentCategoryId: categoryId },
          select: { id: true },
        });
        categoryIds = [categoryId, ...children.map((child) => child.id)];
      }
      const data = await prisma.kbArticle.findMany({
        select: summaryFields,
        where: {
          tenantId,
          categoryId: { in: categoryIds },
          status: options.status ?? 'PUBLISHED',
        },
        orderBy: { updatedAt: 'desc' },
        take: Math.min(Math.max(options.limit ?? 50, 1), 200),
      });
      return { category, data };
    },

    /**
     * Batch lookup used by other services (ticket-service hydrates the article
     * titles attached to a ticket through this). Returns only the fields a
     * caller needs to render a link, never the body.
     */
    async getArticleSummaries(tenantId: string, ids: string[]) {
      const unique = [...new Set(ids.filter(Boolean))].slice(0, 200);
      if (unique.length === 0) return [];
      const articles = await prisma.kbArticle.findMany({
        where: { tenantId, status: 'PUBLISHED', id: { in: unique } },
        select: { id: true, title: true, slug: true, status: true, categoryId: true, updatedAt: true },
      });
      return articles;
    },
  };
}
