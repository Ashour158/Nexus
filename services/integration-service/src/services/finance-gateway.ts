import { ServiceUnavailableError, ValidationError } from '@nexus/service-utils';

/**
 * The only door between the external API and the finance service.
 *
 * The interface is deliberately smaller than finance's own API: there is no
 * `sendQuote`, no `capturePayment`, no `refund`. Not "we don't call it" — it is
 * not expressible. An integration can create drafts and read state; sending to a
 * customer and moving money happen in a human session, and this port gives an
 * external token no way to reach them.
 */

export interface FinanceGateway {
  listQuotes(tenantId: string, opts: { limit: number; status?: string }): Promise<unknown>;
  getQuote(tenantId: string, id: string): Promise<unknown | null>;
  createQuote(tenantId: string, body: unknown, ctx: { idempotencyKey: string; tokenId: string }): Promise<unknown>;
  listInvoices(tenantId: string, opts: { limit: number }): Promise<unknown>;
  getInvoice(tenantId: string, id: string): Promise<unknown | null>;
  createInvoice(tenantId: string, body: unknown, ctx: { idempotencyKey: string; tokenId: string }): Promise<unknown>;
  listProducts(tenantId: string, opts: { limit: number }): Promise<unknown>;
}

export interface HttpFinanceGatewayOptions {
  baseUrl?: string;
  serviceToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface FinanceEnvelope {
  success?: boolean;
  data?: unknown;
  error?: { code?: string; message?: string };
}

export function createHttpFinanceGateway(opts: HttpFinanceGatewayOptions = {}): FinanceGateway {
  const baseUrl = (opts.baseUrl ?? process.env.FINANCE_SERVICE_URL ?? 'http://localhost:3002').replace(/\/$/, '');
  const serviceToken = opts.serviceToken ?? process.env.INTERNAL_SERVICE_TOKEN ?? '';
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 5000;

  async function call(
    method: 'GET' | 'POST',
    path: string,
    ctx: { tenantId: string; tokenId: string; idempotencyKey?: string; body?: unknown }
  ): Promise<FinanceEnvelope | null> {
    if (!serviceToken) {
      throw new ServiceUnavailableError(
        'finance-service (INTERNAL_SERVICE_TOKEN is not configured)'
      );
    }
    let response: Response;
    try {
      response = await doFetch(baseUrl + path, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-service-token': serviceToken,
          'x-tenant-id': ctx.tenantId,
          'x-api-token-id': ctx.tokenId,
          ...(ctx.idempotencyKey ? { 'idempotency-key': ctx.idempotencyKey } : {}),
        },
        body: ctx.body === undefined ? undefined : JSON.stringify(ctx.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'network error';
      throw new ServiceUnavailableError('finance-service (' + message + ')');
    }

    const text = await response.text().catch(() => '');
    let parsed: FinanceEnvelope = {};
    try {
      parsed = text ? (JSON.parse(text) as FinanceEnvelope) : {};
    } catch {
      parsed = {};
    }

    if (response.status === 404) return null;
    if (response.status === 400 || response.status === 422) {
      throw new ValidationError(parsed.error?.message ?? 'finance-service rejected the request');
    }
    if (response.status === 401 || response.status === 403) {
      // The service credential was refused: that is our configuration problem,
      // not the caller's, and it must not read as "your token is wrong".
      throw new ServiceUnavailableError('finance-service (service credential refused)');
    }
    if (!response.ok) {
      throw new ServiceUnavailableError(
        'finance-service (' + (parsed.error?.message ?? 'status ' + response.status) + ')'
      );
    }
    return parsed;
  }

  return {
    async listQuotes(tenantId, { limit, status }) {
      const query = '?limit=' + limit + (status ? '&status=' + encodeURIComponent(status) : '');
      const body = await call('GET', '/api/v1/internal/revenue/quotes' + query, {
        tenantId,
        tokenId: 'gateway',
      });
      return body?.data ?? { data: [] };
    },

    async getQuote(tenantId, id) {
      const body = await call('GET', '/api/v1/internal/revenue/quotes/' + encodeURIComponent(id), {
        tenantId,
        tokenId: 'gateway',
      });
      return body?.data ?? null;
    },

    async createQuote(tenantId, body, ctx) {
      const result = await call('POST', '/api/v1/internal/revenue/quotes', {
        tenantId,
        tokenId: ctx.tokenId,
        idempotencyKey: ctx.idempotencyKey,
        body,
      });
      return result?.data ?? null;
    },

    async listInvoices(tenantId, { limit }) {
      const body = await call('GET', '/api/v1/internal/revenue/invoices?limit=' + limit, {
        tenantId,
        tokenId: 'gateway',
      });
      return body?.data ?? { data: [] };
    },

    async getInvoice(tenantId, id) {
      const body = await call('GET', '/api/v1/internal/revenue/invoices/' + encodeURIComponent(id), {
        tenantId,
        tokenId: 'gateway',
      });
      return body?.data ?? null;
    },

    async createInvoice(tenantId, body, ctx) {
      const result = await call('POST', '/api/v1/internal/revenue/invoices', {
        tenantId,
        tokenId: ctx.tokenId,
        idempotencyKey: ctx.idempotencyKey,
        body,
      });
      return result?.data ?? null;
    },

    async listProducts(tenantId, { limit }) {
      const body = await call('GET', '/api/v1/internal/revenue/products?limit=' + limit, {
        tenantId,
        tokenId: 'gateway',
      });
      return body?.data ?? [];
    },
  };
}
