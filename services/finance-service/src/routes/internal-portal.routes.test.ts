import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import type { NexusProducer } from '@nexus/kafka';
import type { FinancePrisma } from '../prisma.js';
import { registerInternalPortalRoutes } from './internal-portal.routes.js';

const transitions = vi.hoisted(() => ({
  acceptQuote: vi.fn().mockResolvedValue({ status: 'ACCEPTED' }),
  rejectQuote: vi.fn().mockResolvedValue({ status: 'REJECTED' }),
  convertQuoteToOrder: vi.fn(),
}));
vi.mock('../use-cases/commercial-records.use-case.js', () => ({ createCommercialRecordsUseCase: () => transitions }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it('pins owner-restricted portal shares to both tenant and sender without projecting the owner', async () => {
  const app = Fastify();
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'fixture');
  const findFirst = vi.fn().mockResolvedValue(null);
  await registerInternalPortalRoutes(app, { legalEntity: { findFirst: vi.fn().mockResolvedValue({ legalName: 'Test Seller' }) }, quote: { findFirst } } as unknown as FinancePrisma, {} as NexusProducer);
  const response = await app.inject({
    method: 'GET', url: '/api/v1/internal/quotes/q?ownedBy=sender',
    headers: { 'x-service-token': 'fixture', 'x-tenant-id': 'tenant-1' },
  });
  expect(response.statusCode).toBe(404);
  expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'q', tenantId: 'tenant-1', ownerId: 'sender' } }));
  expect(findFirst.mock.calls[0]?.[0].select.ownerId).toBeUndefined();
  await app.close();
});

it('keeps shared quote decisions scoped to the current version and separate from conversion', async () => {
  const app = Fastify();
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'fixture');
  const quote = { status: 'VIEWED', version: 4, expiresAt: new Date(Date.now() + 60000) };
  const count = vi.fn().mockResolvedValue(1);
  const findFirst = vi.fn(async () => quote);
  await registerInternalPortalRoutes(app, { legalEntity: { findFirst: vi.fn().mockResolvedValue({ legalName: 'Test Seller' }) }, quote: { findFirst }, cpqTransitionLedger: { count } } as unknown as FinancePrisma, {} as NexusProducer);
  const send = (decision: string, version: number, service = 'fixture') => app.inject({
    method: 'POST', url: '/api/v1/internal/quotes/quote-42/decision',
    headers: { 'x-service-token': service, 'x-tenant-id': 'tenant-1' },
    payload: { decision, version },
  });
  try {
    expect((await send('accept', 4, '')).statusCode).toBe(401);
    expect((await send('accept', 3)).statusCode).toBe(409);
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'quote-42', tenantId: 'tenant-1' } }));
    expect((await send('accept', 4)).json().data.status).toBe('ACCEPTED');
    quote.status = 'ACCEPTED';
    expect((await send('accept', 4)).json().data.status).toBe('ACCEPTED');
    expect((await send('reject', 4)).statusCode).toBe(409);
    expect(transitions.acceptQuote).toHaveBeenCalledTimes(1);
    expect(transitions.acceptQuote).toHaveBeenCalledWith(expect.anything(), 'quote-42',
      { idempotencyKey: 'portal:quote-42:4:accept:1', expectedQuoteVersion: 4 });
    expect(transitions.convertQuoteToOrder).not.toHaveBeenCalled();
    quote.status = 'SENT';
    expect((await send('reject', 4)).json().data.status).toBe('REJECTED');
    quote.expiresAt = new Date(0);
    expect((await send('reject', 4)).statusCode).toBe(409);
    expect(transitions.rejectQuote).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});

it('closes earlier sibling offers without exposing the winning quote or deal', async () => {
  const app = Fastify();
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'fixture');
  const findFirst = vi.fn().mockResolvedValueOnce({ id: 'alt', dealId: 'private-deal', status: 'VIEWED' })
    .mockResolvedValueOnce({ id: 'private-winner' });
  await registerInternalPortalRoutes(app, { legalEntity: { findFirst: vi.fn().mockResolvedValue({ legalName: 'Test Seller' }) }, quote: { findFirst } } as unknown as FinancePrisma, {} as NexusProducer);
  const response = await app.inject({
    method: 'GET', url: '/api/v1/internal/quotes/alt',
    headers: { 'x-service-token': 'fixture', 'x-tenant-id': 'tenant-1' },
  });
  expect(findFirst.mock.calls[1]?.[0].where).toMatchObject({ tenantId: 'tenant-1', dealId: 'private-deal', id: { not: 'alt' } });
  expect(response.json().data.superseded).toBe(true);
  expect(response.body).not.toContain('private-');
  await app.close();
});
