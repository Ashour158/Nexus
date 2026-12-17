import { afterEach, expect, it, vi } from 'vitest';
import { queueQuoteDelivery } from './quote-delivery.js';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('fails without the approved buyer email, then queues only the bound EUR package once on retry', async () => {
  vi.stubEnv('APP_URL', 'https://crm.example.org');
  const pkg = { quoteNumber: 'Q1', documentId: 'doc', accountId: 'account', contactId: 'buyer', quoteVersion: 2,
    currency: 'EUR', total: '40.25', signature: 'a'.repeat(43) };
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
  await queueQuoteDelivery(deps, 'tenant', 'quote', true);
  await queueQuoteDelivery(deps, 'tenant', 'quote', true);
  expect(row.to).toBe(email);
  expect(row.body).toContain('EUR 40.25');
  expect(row.body).toContain('https://crm.example.org/api/customer/package?');
  expect(fetch.mock.calls.every(([url]) => !url.includes('/deals/'))).toBe(true);
  expect(processQueue).toHaveBeenCalledTimes(1);
});
