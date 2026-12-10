import type { FastifyInstance } from 'fastify';
import { ServiceDeps, fail, tenantOf, userOf } from './types.js';
import {
  createTemplate,
  deleteTemplate,
  getTemplate,
  listTemplates,
  renderTemplate,
  updateTemplate,
} from '../services/template.service.js';

export function registerTemplateRoutes(app: FastifyInstance, deps: ServiceDeps) {
  const { prisma } = deps;

  app.get('/templates', async (req) => {
    const tenantId = tenantOf(req);
    const q = req.query as { activeOnly?: string; category?: string };
    return listTemplates(prisma, {
      tenantId,
      activeOnly: q.activeOnly === 'true' || q.activeOnly === '1',
      category: q.category ?? null,
    });
  });

  app.get('/templates/:id', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { id } = req.params as { id: string };
    const found = await getTemplate(prisma, { tenantId, id });
    if (!found) return fail(reply, 404, 'TEMPLATE_NOT_FOUND', 'Email template not found.');
    return found;
  });

  app.post('/templates', async (req, reply) => {
    const tenantId = tenantOf(req);
    const body = (req.body ?? {}) as { name?: string; subject?: string; body?: string; category?: string };
    if (!body.name || !body.subject || !body.body) {
      return fail(reply, 400, 'VALIDATION_ERROR', 'name, subject, and body are required.');
    }
    const existing = await getTemplate(prisma, { tenantId, name: body.name });
    if (existing) return fail(reply, 409, 'TEMPLATE_EXISTS', `A template named "${body.name}" already exists.`);
    const created = await createTemplate(prisma, {
      tenantId,
      name: body.name,
      subject: body.subject,
      body: body.body,
      category: body.category,
      createdBy: userOf(req),
    });
    return reply.code(201).send(created);
  });

  app.patch('/templates/:id', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { id } = req.params as { id: string };
    const updated = await updateTemplate(prisma, { tenantId, id, ...(req.body as any) });
    if (!updated) return fail(reply, 404, 'TEMPLATE_NOT_FOUND', 'Email template not found.');
    return updated;
  });

  app.delete('/templates/:id', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { id } = req.params as { id: string };
    const ok = await deleteTemplate(prisma, { tenantId, id });
    if (!ok) return fail(reply, 404, 'TEMPLATE_NOT_FOUND', 'Email template not found.');
    return { success: true };
  });

  app.post('/templates/:id/render', async (req, reply) => {
    const tenantId = tenantOf(req);
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { variables?: Record<string, string> };
    const template = await getTemplate(prisma, { tenantId, id });
    if (!template) return fail(reply, 404, 'TEMPLATE_NOT_FOUND', 'Email template not found.');
    const rendered = renderTemplate(template, body.variables ?? {});
    return { ...rendered, templateId: template.id };
  });
}
