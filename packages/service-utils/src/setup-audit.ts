import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { callInternalService } from './internal-client.js';

const models = new Map(Object.entries({
  'tax-rates': 'taxRate', 'tax-zones': 'taxZone', currencies: 'currency',
  'field-permissions': 'fieldPermission', 'custom-fields': 'customFieldDefinition',
  'validation-rules': 'validationRule', 'global-sets': 'globalPicklistSet', translations: 'labelTranslation',
  'custom-modules': 'customModule', 'custom-modules/:moduleId/fields': 'customModuleField',
  'custom-modules/:moduleId/layouts': 'customModuleLayout', layouts: 'pageLayout',
  'layouts/:layoutId/rules': 'layoutRule', templates: 'emailTemplate', 'templates/email': 'emailTemplate',
  'templates/sms': 'smsTemplate', 'templates/whatsapp': 'whatsAppTemplate',
}));
// Do not store raw request bodies, template content, credentials, or unrelated account details.
export const setupKeys = ['name','code','label','apiName','symbol','decimalPlaces','isBase','rate','taxType','isDefault',
  'isActive','module','field','roleName','canRead','canEdit','apiKey','entityType','entityKey','locale','fieldType','required','position'] as const;
type Row = Record<string, unknown>;
function snapshot(row: Row) {
  return Object.fromEntries(setupKeys.flatMap(k => {
    const value = row[k];
    return typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' ? [[k, value]] : [];
  }));
}

export function registerSetupAudit(app: FastifyInstance, prisma: object) {
  const pending = new WeakMap<FastifyRequest, { model: string; before?: Row; tenantId: string; userId: string }>();
  app.addHook('preHandler', async req => {
    if (!['POST','PUT','PATCH','DELETE'].includes(req.method)) return;
    const model = models.get(req.routeOptions.url?.replace(/^\/api\/v1\//, '').replace(/\/:id$/, '') ?? '');
    const user = req.user as { tenantId?: string; sub?: string } | undefined;
    if (!model || !user?.tenantId || !user.sub) return;
    const tenantId = user.tenantId;
    const id = (req.params as { id?: string }).id;
    const body = (req.body ?? {}) as Row;
    let where: Row | undefined;
    if (id) where = { tenantId, id };
    else if (model === 'fieldPermission' && [body.module, body.field, body.roleName].every(v => typeof v === 'string')) {
      where = { tenantId, module: body.module, field: body.field, roleName: body.roleName, deletedAt: null };
    }
    const delegate = (prisma as Record<string, {findFirst(args: { where: Row }): Promise<Row | null>}>)[model];
    const before = where && delegate ? await delegate.findFirst({ where }) : undefined;
    pending.set(req, { model, before: before ?? undefined, tenantId, userId: user.sub });
  });

  app.addHook('preSerialization', async (req, reply, payload) => {
    const change = pending.get(req);
    if (!change || reply.statusCode >= 300 || !(payload as {success?: boolean})?.success) return payload;
    pending.delete(req);
    const { before, model, tenantId, userId } = change;
    const row = (payload as {data?: Row}).data ?? {};
    const action = req.method === 'DELETE' ? 'DELETE' : before || req.method !== 'POST' ? 'UPDATE' : 'CREATE';
    const body = {
      id: randomUUID(), userId, action, resource: model.charAt(0).toUpperCase() + model.slice(1),
      resourceId: row.id ?? before?.id, oldValue: before && snapshot(before),
      newValue: action === 'DELETE' ? undefined : snapshot(row),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await callInternalService({
          service: 'auth-service', baseUrl: process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000',
          path: '/api/v1/internal/setup-audit', method: 'POST', timeoutMs: 1800, tenantId, body,
        });
        break;
      } catch {
        if (attempt) req.log.error({ eventId: body.id, tenantId, model, action }, 'Setup audit delivery failed');
      }
    }
    return payload;
  });
}
