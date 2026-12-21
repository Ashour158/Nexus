import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ValidationError, ServiceUnavailableError } from '@nexus/service-utils';
import { CreateWebhookSubscriptionSchema } from '@nexus/validation';
import { apiPrincipal, requireApiToken } from '../api-tokens/plugin.js';
import { publicWrite } from '../lib/public-write.js';
import { objectParams, objectServices, pageCursor, pageQuery, publicObjectRequest, readScope, type ObjectName } from '../services/public-objects.js';
import { publishedPolicy } from '../api-versioning.js';
import type { PublicApiDeps } from './public-api.routes.js';

const send = z.object({ approvalRequestId: z.string().min(1).max(200) }).strict();
const capture = send.extend({
  amount: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  reference: z.string().trim().min(1).max(200),
  method: z.enum(['BANK_TRANSFER', 'CREDIT_CARD', 'ACH', 'CHECK', 'WIRE', 'CRYPTO', 'OTHER']),
});
function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new ValidationError('Invalid request', result.error.flatten());
  return result.data;
}

export async function registerPublicV1(
  app: FastifyInstance, deps: PublicApiDeps, schemas: { quotes: z.ZodTypeAny; invoices: z.ZodTypeAny }
) {
  const base = '/api/v1/ext/v1';
  const guard = (...scopes: string[]) => ({ preHandler: requireApiToken(scopes, deps.auth) });
  const call = deps.objects ?? publicObjectRequest;
  app.get(base + '/capabilities', guard(), async req => {
    const principal = apiPrincipal(req);
    const operations = [];
    for (const resource of Object.keys(objectServices) as ObjectName[]) {
      const path = resource === 'custom-objects' ? resource + '/:apiName' : resource;
      operations.push(
        { method:'GET', path, scope:readScope(resource) },
        { method:'GET', path:path + '/:id', scope:readScope(resource) },
      );
    }
    for (const resource of ['quotes','invoices']) {
      const scope = 'revenue:' + resource + ':write';
      operations.push({ method:'POST', path:resource, scope },
        { method:'POST', path:resource + '/:id/' + (resource === 'quotes' ? 'send' : 'capture'), scope });
    }
    operations.push({ method:'GET', path:'webhooks', scope:'webhooks:read' },
      { method:'POST', path:'webhooks', scope:'webhooks:write' },
      { method:'POST', path:'webhooks/:id/deliveries/:deliveryId/replay', scope:'webhooks:write' });
    return { success:true, data:{
      version:'v1', base, versions:publishedPolicy(), pageLimit:200,
      operations:operations.map(op => ({ ...op, enabled:principal.scopes.includes(op.scope), idempotencyKey:op.method === 'POST' })),
    } };
  });
  app.get(base + '/whoami', guard(), async req => ({ success: true, data: apiPrincipal(req) }));

  for (const resource of [...Object.keys(objectServices) as ObjectName[], 'webhooks' as const]) {
    const route = base + '/' + resource + (resource === 'custom-objects' ? '/:apiName' : '');
    const auth = guard(resource === 'webhooks' ? 'webhooks:read' : readScope(resource));
    app.get(route, auth, async req => {
      const principal = apiPrincipal(req);
      const { apiName } = parse(objectParams, req.params);
      const { cursor, limit } = parse(pageQuery, req.query);
      const token = pageCursor(principal, resource + '/' + (apiName ?? ''));
      const afterId = token.decode(cursor);
      const data = resource === 'webhooks'
        ? await deps.webhooks.listSubscriptions({ limit: limit + 1, afterId })
        : await call({ principal, resource, apiName, afterId, limit: limit + 1 });
      if (!Array.isArray(data)) throw new ServiceUnavailableError('Malformed object page');
      return { success: true, data: data.slice(0, limit), nextCursor: data.length > limit ? token.encode(data[limit - 1].id) : null };
    });
    if (resource !== 'webhooks') app.get(route + '/:id', auth, async req => {
      const { apiName, id } = parse(objectParams, req.params);
      const data = await call({ principal: apiPrincipal(req), resource, apiName, id });
      return { success: true, data };
    });
  }

  for (const resource of ['quotes', 'invoices'] as const) {
    const route = base + '/' + resource;
    const auth = guard('revenue:' + resource + ':write');
    app.post(route, auth, async (req, reply) => {
      const principal = apiPrincipal(req);
      const body = parse(schemas[resource], req.body);
      const data = await publicWrite(req, deps.redis, route, body, async key => {
        const create = resource === 'quotes' ? 'createQuote' : 'createInvoice';
        const result = await deps.finance[create](principal.tenantId, body, { idempotencyKey: key, tokenId: principal.tokenId });
        const row = parse(z.object({ id: z.string(), status: z.string() }), result);
        return row;
      });
      return reply.code(201).send({ success: true, data });
    });
    const action = resource === 'quotes' ? 'send' : 'capture';
    for (const prefix of [base, '/ext']) {
      app.post(prefix + '/' + resource + '/:id/' + action, auth, async req => {
        const { id } = parse(objectParams.required({ id: true }), req.params);
        const body = parse(action === 'send' ? send : capture, req.body);
        const data = await publicWrite(req, deps.redis, resource + '/' + id + '/' + action, body,
          key => call({ principal: apiPrincipal(req), resource, id, action, key, body }));
        return { success: true, data };
      });
    }
  }

  app.post(base + '/webhooks/:id/deliveries/:deliveryId/replay', guard('webhooks:write'), async (req, reply) => {
    const { id, deliveryId } = parse(z.object({id:z.string().min(1).max(200),deliveryId:z.string().min(1).max(200)}),req.params);
    const data = await publicWrite(req,deps.redis,'webhooks/' + id + '/deliveries/' + deliveryId + '/replay',{},async () => {
      if (!await deps.webhooks.replayDelivery(deliveryId,id)) throw new ValidationError('Only failed deliveries can be replayed.');
      return { replayed:true };
    });
    return reply.code(202).send({success:true,data});
  });
  app.post(base + '/webhooks', guard('webhooks:write'), async (req, reply) => {
    const input = parse(CreateWebhookSubscriptionSchema.strict(), req.body);
    const data = await publicWrite(req, deps.redis, 'webhooks', input, async () => deps.webhooks.createSubscription(input));
    return reply.code(201).send({ success: true, data });
  });
}
