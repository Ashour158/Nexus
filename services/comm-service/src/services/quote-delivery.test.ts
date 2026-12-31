import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { queueQuoteDelivery, registerQuoteDelivery } from './quote-delivery.js';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const path = '/api/v1/quote-delivery/c123456789012345678901234';
async function readReceipt(worker: 'PENDING' | 'DISABLED' | 'UNAVAILABLE', status?: string, permissions = ['quotes:read']) {
  const app = Fastify();
  const findFirst = vi.fn(async () => status ? { status } : null);
  app.addHook('preHandler', async req => {
    Object.assign(req, { user: { tenantId: 'tenant', permissions } });
  });
  registerQuoteDelivery(app, { prisma: { commOutbox: { findFirst } } } as never, worker);
  try {
    const response = await app.inject({ method: 'GET', url: path });
    const retry = await app.inject({ method: 'POST', url: path });
    expect(retry.statusCode).toBe(403);
    expect(findFirst).toHaveBeenCalledTimes(permissions.length ? 1 : 0);
    if (permissions.length) expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: 'tenant', id: expect.stringMatching(/^quote-[a-f0-9]{64}$/) },
    }));
    return { code: response.statusCode, data: response.json().data };
  } finally { await app.close(); }
}

it.each(['PENDING', 'DISABLED', 'UNAVAILABLE'] as const)('reports %s only in the absence of a receipt', async worker => {
  expect(await readReceipt(worker)).toEqual({ code: 200, data: { status: worker } });
  expect((await readReceipt(worker, 'SENT')).data.status).toBe('SENT');
});

it('discloses no receipt without read permission and flags disabled retries on prior failures', async () => {
  expect((await readReceipt('DISABLED', 'FAILED', [])).code).toBe(403);
  expect((await readReceipt('DISABLED', 'FAILED')).data).toEqual({ status: 'FAILED', deliveryDisabled: true });
});

it.each([undefined, 'QUEUED', 'PROCESSING', 'SENT', 'DELIVERED', 'SUPPRESSED', 'HELD'])(
  'never enqueues or drains the queue on a retry with status %s', async status => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const processQueue = vi.fn();
    const commOutbox = { findFirst: async () => status ? { status } : null };
    await queueQuoteDelivery({ prisma: { commOutbox }, outbox: { processQueue } } as never, 'tenant', 'quote', true);
    expect(fetch).not.toHaveBeenCalled();
    expect(processQueue).not.toHaveBeenCalled();
  });

it.each([['EUR', '40.25'], ['KWD', '12.345'], ['JPY', '500']])(
  'rejects a stale amount scale or missing email, then queues only the bound %s package once', async (currency, total) => {
  vi.stubEnv('APP_URL', 'https://crm.example.org');
  const pkg = { quoteNumber: 'Q1', documentId: 'doc', accountId: 'account', contactId: 'buyer', quoteVersion: 2,
    currency, total, signature: 'a'.repeat(43) };
  let email = '';
  const fetch = vi.fn(async (url: string) => Response.json({ data: url.includes('quote-delivery') ? pkg : { id: 'buyer', accountId: 'account', email } }));
  vi.stubGlobal('fetch', fetch);
  let row: any;
  const processQueue = vi.fn(async () => { row.status = 'SENT'; });
  const deps = { log: { warn: vi.fn() }, outbox: { processQueue }, prisma: {
    emailTemplate: { findFirst: vi.fn() },
    commOutbox: { findFirst: () => row, upsert: ({ create }: any) => { row = create; },
      updateMany: ({ data }: any) => Object.assign(row, data) },
  } } as never;
  await queueQuoteDelivery(deps, 'tenant', 'quote', false, pkg);
  expect(row.status).toBe('FAILED');
  email = 'procurement@example.org';
  pkg.total = total + (currency === 'JPY' ? '.00' : '0');
  await queueQuoteDelivery(deps, 'tenant', 'quote', true);
  expect(row.status).toBe('FAILED');
  expect(processQueue).not.toHaveBeenCalled();
  pkg.total = total;
  await queueQuoteDelivery(deps, 'tenant', 'quote', true);
  await queueQuoteDelivery(deps, 'tenant', 'quote', true);
  expect(row.to).toBe(email);
  expect(row.body).toContain(currency + ' ' + total);
  expect(row.body).toContain('https://crm.example.org/api/customer/package?');
  expect(fetch.mock.calls.every(([url]) => !url.includes('/deals/'))).toBe(true);
  expect(processQueue).toHaveBeenCalledTimes(1);
});
