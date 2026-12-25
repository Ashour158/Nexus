import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/knowledge-client/index.js';
import { createKnowledgeService } from '../services/knowledge.service.js';
import { registerKnowledgeRoutes } from '../routes/knowledge.routes.js';

const url = process.env.NEXUS_TEST_KNOWLEDGE_DATABASE_URL;
if (url) {
  const { hostname, pathname } = new URL(url);
  const sharedCI = process.env.GITHUB_ACTIONS === 'true' && pathname === '/nexus_knowledge';
  if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname) ||
      !(sharedCI || /^\/(?:qa_[a-z0-9_]+|nexus_suite_knowledge_service)$/.test(pathname))) {
    throw new Error('Use a local test database');
  }
}

it.skipIf(!url)('withholds attachments and unpublished articles from portal personas and ordinary readers', async () => {
  const raw = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const app = Fastify();
  const service = createKnowledgeService(Object.assign(raw, { $read: raw }));
  app.addHook('onRequest', async request => {
    const persona = request.headers['x-persona'];
    Object.assign(request, { user: { tenantId: persona === 'foreign' ? 'other' : tenantId, sub: 'user',
      permissions: persona === 'support' || persona === 'customer' ? [] : ['knowledge:read'] } });
  });
  await registerKnowledgeRoutes(app, service);
  try {
    const files = [{ name: 'private.txt', content: 'YWJj' }];
    const row = await service.createArticle(tenantId, 'author', { title: 'Restricted', body: 'Private', attachments: files });
    const root = '/api/v1/knowledge/articles';
    const get = (persona: string, path = root + '/' + row.id) => app.inject({ url: path, headers: { 'x-persona': persona } });
    expect((await get('reader')).statusCode).toBe(404);
    expect((await get('reader', root + '?status=DRAFT')).json().data).toEqual([]);
    const link = root + '?view=published-detail&articleId=' + row.id;
    expect((await get('reader', link + '&status=DRAFT')).json().data).toEqual([]);
    await service.publishArticle(tenantId, row.id);
    expect((await get('reader', link)).json().data).toMatchObject([{id:row.id, attachments:files}]);
    expect((await get('foreign', link)).json().data).toEqual([]);
    expect((await get('reader')).json().data.attachments).toEqual(files);
    expect((await get('reader', root)).body).not.toContain('private.txt');
    expect((await get('foreign')).statusCode).toBe(404);
    for (const role of ['customer','support']) expect((await get(role)).statusCode).toBe(403);
    await service.archiveArticle(tenantId, row.id);
    expect((await get('reader', link)).json().data).toEqual([]);
    expect((await get('reader')).statusCode).toBe(404);
  } finally {
    await app.close();
    await raw.kbArticle.deleteMany({ where: { tenantId } });
    await raw.$disconnect();
  }
});
