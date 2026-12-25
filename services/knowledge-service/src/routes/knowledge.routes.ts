import { patchSchema } from '@nexus/validation';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { checkPermission, PERMISSIONS, ValidationError } from '@nexus/service-utils';
import type { createKnowledgeService } from '../services/knowledge.service.js';
import { KB_READ, KB_WRITE } from './guards.js';

function editor(request: FastifyRequest) {
  const user = (request as unknown as { user: { permissions?: string[] } }).user;
  return checkPermission(user?.permissions ?? [], PERMISSIONS.KNOWLEDGE.MANAGE);
}

// Store small documents atomically with the article. No public file URL or
// unscoped storage key can expose an editorial draft.
const attachments = z.array(z.object({
  name: z.string().min(1).max(128).regex(/^[^/\\\x00-\x1f]+\.(pdf|txt|png|jpe?g)$/i),
  content: z.string().min(4).max(524288).refine(value =>
    Buffer.from(value, 'base64').toString('base64') === value, 'Invalid attachment'),
})).max(4).refine(files => files.reduce((total, file) =>
  total + Buffer.byteLength(file.content, 'base64'), 0) <= 393216, 'Attachments exceed 384 KB');

const ArticleBody = z.object({
  title: z.string().min(1),
  slug: z.string().optional(),
  body: z.string().min(1),
  categoryId: z.string().nullable().optional(),
  attachments: attachments.optional(),
  tags: z.array(z.string()).default([]),
  status: z.enum(['DRAFT', 'PUBLISHED']).optional(),
  dealStages: z.array(z.string()).default([]),
});

export async function registerKnowledgeRoutes(
  app: FastifyInstance,
  knowledge: ReturnType<typeof createKnowledgeService>
): Promise<void> {
  app.get('/api/v1/knowledge/categories', { preHandler: KB_READ }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    return reply.send({ success: true, data: await knowledge.listCategories(tenantId) });
  });
  app.post('/api/v1/knowledge/categories', { preHandler: KB_WRITE }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const body = z.object({ name: z.string().min(1), icon: z.string().optional(), parentCategoryId: z.string().optional(), position: z.number().optional() }).parse(request.body);
    return reply.code(201).send({ success: true, data: await knowledge.createCategory(tenantId, body) });
  });
  /**
   * Full-text article search. `q` is the only required input; `categoryId`
   * narrows to a branch, `status` defaults to PUBLISHED so drafts never leak to
   * an agent, and `mode` in the response says whether the hit came from the
   * full-text index or the substring fallback (useful when tuning synonyms).
   */
  app.get('/api/v1/knowledge/search', { preHandler: KB_READ }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const parsed = z
      .object({
        q: z.string().min(1).max(200),
        categoryId: z.string().optional(),
        status: z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
        offset: z.coerce.number().int().min(0).optional(),
      })
      .safeParse(request.query);
    if (!parsed.success) throw new ValidationError('Invalid search', parsed.error.flatten());
    const data = await knowledge.searchArticles(tenantId, editor(request) ? parsed.data : { ...parsed.data, status: 'PUBLISHED' });
    return reply.send({ success: true, ...data });
  });

  // Category tree with article counts, for the KB browser.
  app.get('/api/v1/knowledge/categories/tree', { preHandler: KB_READ }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    return reply.send({ success: true, data: await knowledge.categoryTree(tenantId) });
  });

  // Articles in one category, optionally including its children.
  app.get('/api/v1/knowledge/categories/:id/articles', { preHandler: KB_READ }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const query = z
      .object({
        includeChildren: z.coerce.boolean().optional(),
        status: z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      })
      .parse(request.query);
    const result = await knowledge.listByCategory(tenantId, id, editor(request) ? query : { ...query, status: 'PUBLISHED' });
    if (!result) {
      return reply.code(404).send({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Category not found', requestId: request.id },
      });
    }
    return reply.send({ success: true, ...result });
  });

  app.get('/api/v1/knowledge/articles', { preHandler: KB_READ }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    // Resolve reader links against published content only. Never reveal whether
    // an unavailable link points at a draft, a removed article or another tenant.
    if ((request.query as { view?: string }).view === 'published-detail') {
      const { articleId } = z.object({ articleId: z.string().cuid() }).parse(request.query);
      const article = await knowledge.getArticle(tenantId, articleId, false);
      return reply.send({ success: true, data: article ? [article] : [] });
    }
    const query = z.object({ categoryId: z.string().optional(), status: z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']).optional(), search: z.string().optional() }).parse(request.query);
    return reply.send({ success: true, data: await knowledge.listArticles(tenantId, editor(request) ? query : { ...query, status: 'PUBLISHED' }) });
  });
  app.post('/api/v1/knowledge/articles', { preHandler: KB_WRITE }, async (request, reply) => {
    const user = (request as unknown as { user: { tenantId: string; sub: string } }).user;
    return reply.code(201).send({ success: true, data: await knowledge.createArticle(user.tenantId, user.sub, ArticleBody.parse(request.body)) });
  });
  app.get('/api/v1/knowledge/articles/for-stage/:stageId', { preHandler: KB_READ }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { stageId } = z.object({ stageId: z.string().min(1) }).parse(request.params);
    return reply.send({ success: true, data: await knowledge.getArticlesForStage(tenantId, stageId) });
  });
  app.get('/api/v1/knowledge/articles/top', { preHandler: KB_READ }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(50).default(10) }).parse(request.query);
    return reply.send({ success: true, data: await knowledge.getTopArticles(tenantId, limit) });
  });
  app.get('/api/v1/knowledge/articles/:id', { preHandler: KB_READ }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
    const data = await knowledge.getArticle(tenantId, id, editor(request));
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Article not found', requestId: request.id } });
    return reply.send({ success: true, data });
  });
  app.patch('/api/v1/knowledge/articles/:id', { preHandler: KB_WRITE }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
    const data = await knowledge.updateArticle(tenantId, id, patchSchema(ArticleBody).parse(request.body));
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Article not found', requestId: request.id } });
    return reply.send({ success: true, data });
  });
  app.post('/api/v1/knowledge/articles/:id/publish', { preHandler: KB_WRITE }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
    return reply.send({ success: true, data: await knowledge.publishArticle(tenantId, id) });
  });
  app.post('/api/v1/knowledge/articles/:id/archive', { preHandler: KB_WRITE }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
    return reply.send({ success: true, data: await knowledge.archiveArticle(tenantId, id) });
  });
  app.post('/api/v1/knowledge/articles/:id/view', { preHandler: KB_READ }, async (request, reply) => {
    const user = (request as unknown as { user: { sub: string; tenantId: string } }).user;
    const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
    const body = z.object({ dealStage: z.string().optional() }).parse(request.body ?? {});
    const data = await knowledge.recordView(id, user.sub, body.dealStage, user.tenantId);
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Article not found', requestId: request.id } });
    return reply.send({ success: true, data });
  });
  app.post('/api/v1/knowledge/articles/:id/helpful', { preHandler: KB_READ }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
    const body = z.object({ helpful: z.boolean() }).parse(request.body ?? {});
    const data = await knowledge.recordHelpful(tenantId, id, body.helpful);
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Article not found', requestId: request.id } });
    return reply.send({ success: true, data });
  });
  app.delete('/api/v1/knowledge/articles/:id', { preHandler: KB_WRITE }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
    const data = await knowledge.deleteArticle(tenantId, id);
    if (!data) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Article not found', requestId: request.id } });
    return reply.send({ success: true, data });
  });
}
