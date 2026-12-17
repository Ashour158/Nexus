import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { currentInternalServiceToken, NexusError, ValidationError, ServiceUnavailableError } from '@nexus/service-utils';
import type { ApiPrincipal } from '../api-tokens/plugin.js';

const name = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,199}$/);
export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(25),
  cursor: z.string().min(1).max(1024).optional(),
}).strict();
export const objectParams = z.object({ id: name.optional(), apiName: name.optional() });

const crm = { url: process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001' };
const finance = { url: process.env.FINANCE_SERVICE_URL ?? 'http://finance-service:3002' };
export const objectServices = {
  contacts: crm, accounts: crm, deals: crm, leads: crm, activities: crm, notes: crm,
  tickets: { url: process.env.TICKET_SERVICE_URL ?? 'http://ticket-service:3029' },
  'custom-objects': { url: process.env.METADATA_SERVICE_URL ?? 'http://metadata-service:3004' },
  reports: { url: process.env.REPORTING_SERVICE_URL ?? 'http://reporting-service:3021' },
  quotes: finance, invoices: finance, products: finance, payments: finance, orders: finance,
};
export type ObjectName = keyof typeof objectServices;

export function readScope(resource: ObjectName) {
  if (resource === 'reports') return 'reports:read';
  return (objectServices[resource] === finance ? 'revenue:' : 'crm:') + resource + ':read';
}

/** Signed keyset cursors are bound to the credential, tenant and concrete object. */
export function pageCursor(principal: ApiPrincipal, resource: string, key?: string) {
  const mac = (data: string) => {
    const secret = key || process.env.PUBLIC_API_CURSOR_SECRET || process.env.INTEGRATION_ENCRYPTION_KEY || process.env.INTEGRATION_SECRET_KEY;
    if (!secret || secret.length < 32) throw new ServiceUnavailableError('Public API cursor signing');
    return createHmac('sha256', secret)
      .update(JSON.stringify(['public:v1', principal.tenantId, principal.tokenId, resource, data])).digest('base64url');
  };
  return {
    encode(id: string) {
      const value = Buffer.from(name.parse(id)).toString('base64url');
      return value + '.' + mac(value);
    },
    decode(cursor?: string) {
      if (cursor == null) return undefined;
      const [data, tag, ...rest] = cursor.split('.');
      if (!data || !tag || rest.length || !/^[a-zA-Z0-9_-]{43}$/.test(tag) ||
          !timingSafeEqual(Buffer.from(tag), Buffer.from(mac(data)))) throw new ValidationError('Invalid cursor');
      return name.parse(Buffer.from(data, 'base64url').toString());
    },
  };
}

export type ObjectRequest = {
  principal: ApiPrincipal; resource: ObjectName; apiName?: string; id?: string;
  limit?: number; afterId?: string; action?: 'send' | 'capture'; key?: string; body?: unknown;
};

export async function publicObjectRequest(args: ObjectRequest): Promise<unknown> {
  const { resource, id, principal, action, key } = args;
  const secret = currentInternalServiceToken();
  if (!secret) throw new ServiceUnavailableError('Object service credentials');
  const suffix = [resource, args.apiName, id, action].filter(Boolean).map(part => encodeURIComponent(name.parse(part))).join('/');
  const target = new URL('/api/v1/internal/' + (action ? 'revenue/' : 'public/objects/') + suffix, objectServices[resource].url);
  if (args.limit) target.searchParams.set('limit', String(args.limit));
  if (args.afterId) target.searchParams.set('afterId', args.afterId);
  let response: Response;
  try {
    response = await fetch(target, {
      method: action ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'x-service-token': secret, 'x-tenant-id': principal.tenantId, 'x-api-token-id': principal.tokenId,
        ...(key ? { 'idempotency-key': key } : {}), ...(action ? { 'content-type': 'application/json' } : {}) },
      body: action ? JSON.stringify(args.body) : undefined,
    });
  } catch {
    throw new ServiceUnavailableError('Object service');
  }
  const result = await response.json().catch(() => null) as { success?: boolean; data?: unknown; error?: { code?: string; message?: string } } | null;
  if ([400, 403, 404, 409, 422].includes(response.status)) {
    throw new NexusError(result?.error?.code ?? 'REQUEST_REJECTED', result?.error?.message ?? 'Request rejected', response.status);
  }
  if (!response.ok || result?.success !== true || result.data == null) throw new ServiceUnavailableError('Object service');
  return result.data;
}
