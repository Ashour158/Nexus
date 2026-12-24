import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { runInTenantScope } from './tenant-scope.js';
import { callInternalService } from './internal-client.js';

const models = new Map(Object.entries({
  'sharing/org-defaults':'orgWideDefault', 'sharing/rules':'sharingRule', 'sharing/manual':'manualShare',
  pipelines:'pipeline', 'pipelines/:id/restore':'pipeline', deals:'deal', 'deals/:id/restore':'deal',
  'feature-flags': 'featureFlag', 'feature-flags/:key': 'featureFlag',
  'integrations/api-tokens': 'apiToken', 'integrations/api-tokens/:id/rotate': 'apiToken',
  'exchange-rates': 'exchangeRate', 'tax-rates': 'taxRate', 'tax-zones': 'taxZone', currencies: 'currency',
  'field-permissions': 'fieldPermission', 'custom-fields': 'customFieldDefinition',
  'validation-rules': 'validationRule', 'global-sets': 'globalPicklistSet', translations: 'labelTranslation',
  'custom-modules': 'customModule', 'custom-modules/:moduleId/fields': 'customModuleField',
  'custom-modules/:moduleId/layouts': 'customModuleLayout', layouts: 'pageLayout',
  'layouts/:layoutId/rules': 'layoutRule', templates: 'emailTemplate', 'templates/email': 'emailTemplate',
  'templates/sms': 'smsTemplate', 'templates/whatsapp': 'whatsAppTemplate',
}));
// Do not store raw request bodies, template content, credentials, or unrelated account details.
export const setupKeys = ['moduleId','format','rows','accessLevel','grantHierarchyAccess',
  'sourceType','sourceValue','targetType','targetValue','recordId','sharedWithUserId',
  'pipelineId','stageId','status','ownerId','key','enabled','rollout','flags','condition','requirement','scopes','rotatedFrom','name','code','label','apiName','symbol','decimalPlaces','isBase','rate','fromCurrency','toCurrency','effectiveFrom','effectiveTo','country','zoneId','taxType','isDefault',
  'isActive','module','field','roleName','canRead','canEdit','apiKey','entityType','entityKey','locale','fieldType','required','position'] as const;
type Row = Record<string, unknown>;
function snapshot(row: Row) {
  return Object.fromEntries(setupKeys.flatMap(k => {
    const raw = row[k];
    const value = raw instanceof Date ? raw.toISOString()
      : k === 'rate' && raw && typeof raw === 'object' ? String(raw) : raw;
    if (['condition', 'requirement', 'scopes'].includes(k) && value && typeof value === 'object') {
      return [[k, JSON.stringify(value).slice(0, 2048)]];
    }
    return typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' ? [[k, value]] : [];
  }));
}

export function registerSetupAudit(app: FastifyInstance, prisma: object) {
  const pending = new WeakMap<FastifyRequest, { model: string; before?: Row; tenantId: string; userId: string }>();
  app.addHook('preHandler', async req => {
    if (!['POST','PUT','PATCH','DELETE'].includes(req.method)) return;
    const model = models.get(req.routeOptions.url?.replace(/^\/(?:api\/v1\/)?/, '').replace(/\/:id$/, '') ?? '');
    const user = req.user as { tenantId?: string; sub?: string } | undefined;
    if (!model || !user?.tenantId || !user.sub) return;
    const tenantId = user.tenantId;
    const id = (req.params as { id?: string }).id;
    const body = (req.body ?? {}) as Row;
    let where: Row | undefined;
    if (id) where = { tenantId, id };
    else if (model === 'orgWideDefault' && typeof body.module === 'string') {
      where = { tenantId, module: body.module };
    }
    else if (model === 'featureFlag' && (req.params as Row).key) where = { tenantId, key: (req.params as Row).key };
    else if (model === 'fieldPermission' && [body.module, body.field, body.roleName].every(v => typeof v === 'string')) {
      where = { tenantId, module: body.module, field: body.field, roleName: body.roleName, deletedAt: null };
    }
    const delegate = (prisma as Record<string, {findFirst(args: { where: Row }): Promise<Row | null>}>)[model];
    // Fastify's handler-scoped ALS wrapper runs after global preHandlers. Bind
    // the verified actor here and await the lazy Prisma query inside that scope.
    const before = where && delegate
      ? await runInTenantScope({ tenantId, userId: user.sub }, async () => await delegate.findFirst({ where }))
      : undefined;
    pending.set(req, { model, before: before ?? undefined, tenantId, userId: user.sub });
  });

  app.addHook('preSerialization', (req, reply, payload, done) => {
    const change = pending.get(req);
    if (!change || reply.statusCode >= 300 || !(payload as {success?: boolean})?.success) {
      // Leave the fast path synchronous for endpoints calling reply.send.
      done(null, payload);
      return;
    }
    pending.delete(req);
    const { before, model, tenantId, userId } = change;
    const result = (payload as {data?: Row}).data ?? {};
    // Token rotation returns a one-time secret alongside the safe record.
    const row: Row = model === 'apiToken' && result.record ? result.record as Row
      : model === 'featureFlag' && Array.isArray(result)
        ? { flags: result.map(item => JSON.stringify(snapshot(item))).join(', ').slice(0, 2048) }
        : result;
    const action = req.method === 'DELETE' ? 'DELETE' : before || req.method !== 'POST' ? 'UPDATE' : 'CREATE';
    const body = {
      id: randomUUID(), userId, action, resource: model.charAt(0).toUpperCase() + model.slice(1),
      resourceId: row.id ?? before?.id, oldValue: before && snapshot(before),
      newValue: action === 'DELETE' ? undefined : snapshot(row),
    };
    async function deliver() {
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
    }
    void deliver().then(() => done(null, payload), done);
  });
}
