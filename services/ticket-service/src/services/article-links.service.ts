/**
 * Knowledge-base articles attached to a ticket.
 *
 * The article body lives in knowledge-service's own database (separate service,
 * separate schema), so this service stores only the article id plus who linked
 * it. Titles are hydrated on read through knowledge-service's internal batch
 * lookup, which means the ticket screen shows "Reset your SMTP password"
 * instead of "kb_01H...".
 *
 * DEGRADATION RULE: hydration is a nicety, the link is the record. If
 * knowledge-service is down or slow, the list still returns every link with
 * `hydrated: false` and the ids intact. A ticket must never fail to load because
 * the knowledge base is having a bad day.
 */

import { ValidationError } from '@nexus/service-utils';
import type { TicketPrisma } from '../prisma.js';

const HYDRATE_TIMEOUT_MS = Math.max(200, Number.parseInt(process.env.KB_HYDRATE_TIMEOUT_MS ?? '1500', 10) || 1500);

export interface HydratedArticle {
  articleId: string;
  note: string | null;
  linkedById: string | null;
  createdAt: Date;
  title?: string;
  slug?: string;
  status?: string;
}

function knowledgeBaseUrl(): string {
  return (process.env.KNOWLEDGE_SERVICE_URL ?? 'http://localhost:3023').replace(/\/$/, '');
}

interface KnowledgeArticleDto {
  id: string;
  title?: string;
  slug?: string;
  status?: string;
}

/**
 * Batch lookup against knowledge-service. Never throws: any failure returns an
 * empty map so callers fall back to ids.
 */
async function fetchArticleSummaries(
  tenantId: string,
  articleIds: string[]
): Promise<Map<string, KnowledgeArticleDto>> {
  const map = new Map<string, KnowledgeArticleDto>();
  if (articleIds.length === 0) return map;

  const token = process.env.INTERNAL_SERVICE_TOKEN;
  const url = `${knowledgeBaseUrl()}/api/v1/internal/knowledge/articles?ids=${encodeURIComponent(
    articleIds.join(',')
  )}`;

  try {
    const response = await fetch(url, {
      headers: {
        ...(token ? { 'x-service-token': token } : {}),
        'x-tenant-id': tenantId,
      },
      signal: AbortSignal.timeout(HYDRATE_TIMEOUT_MS),
    });
    if (!response.ok) return map;
    const payload = (await response.json()) as { data?: { items?: KnowledgeArticleDto[] } };
    for (const item of payload.data?.items ?? []) {
      if (item?.id) map.set(item.id, item);
    }
  } catch {
    // Knowledge base unreachable: ids only, the caller marks hydrated=false.
  }
  return map;
}

export function createArticleLinksService(prisma: TicketPrisma) {
  return {
    async list(tenantId: string, ticketId: string): Promise<{ data: HydratedArticle[]; hydrated: boolean }> {
      const links = await prisma.ticketArticle.findMany({
        where: { tenantId, ticketId },
        orderBy: { createdAt: 'asc' },
      });
      if (links.length === 0) return { data: [], hydrated: true };

      const summaries = await fetchArticleSummaries(
        tenantId,
        links.map((link) => link.articleId)
      );
      const hydrated = summaries.size > 0;
      const data: HydratedArticle[] = links.map((link) => {
        const summary = summaries.get(link.articleId);
        return {
          articleId: link.articleId,
          note: link.note,
          linkedById: link.linkedById,
          createdAt: link.createdAt,
          ...(summary?.title ? { title: summary.title } : {}),
          ...(summary?.slug ? { slug: summary.slug } : {}),
          ...(summary?.status ? { status: summary.status } : {}),
        };
      });
      return { data, hydrated };
    },

    /** Idempotent: linking the same article twice is not an error. */
    async link(
      tenantId: string,
      ticketId: string,
      articleId: string,
      linkedById: string | null,
      note?: string | null
    ) {
      const ticket = await prisma.ticket.findFirst({
        where: { tenantId, id: ticketId, deletedAt: null },
        select: { id: true },
      });
      if (!ticket) return null;

      const summaries = await fetchArticleSummaries(tenantId,[articleId]);
      if (!summaries.has(articleId)) throw new ValidationError('Choose an accessible published article. If the knowledge base is unavailable, retry later.');
      return prisma.ticketArticle.upsert({
        where: { tenantId_ticketId_articleId: { tenantId, ticketId, articleId } },
        create: { tenantId, ticketId, articleId, linkedById, note: note ?? null },
        update: { note: note ?? undefined },
      });
    },

    async unlink(tenantId: string, ticketId: string, articleId: string) {
      const result = await prisma.ticketArticle.deleteMany({
        where: { tenantId, ticketId, articleId },
      });
      return result.count > 0;
    },

    /** Most-linked articles for a tenant, for the "what do agents reach for" view. */
    async mostLinked(tenantId: string, limit = 10) {
      const rows = await prisma.ticketArticle.groupBy({
        by: ['articleId'],
        where: { tenantId },
        _count: { _all: true },
        orderBy: { _count: { articleId: 'desc' } },
        take: limit,
      });
      const summaries = await fetchArticleSummaries(
        tenantId,
        rows.map((row) => row.articleId)
      );
      return rows.map((row) => ({
        articleId: row.articleId,
        links: row._count._all,
        title: summaries.get(row.articleId)?.title ?? null,
      }));
    },
  };
}

export type ArticleLinksService = ReturnType<typeof createArticleLinksService>;
