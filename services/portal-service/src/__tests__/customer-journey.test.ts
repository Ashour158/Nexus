import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { registerPortalAccountRoutes } from '../routes/portal-account.routes.js';
import { createPortalAccountService } from '../services/portal-account.service.js';

afterEach(() => { vi.unstubAllGlobals(); });

it('consumes a customer-set credential once and revokes even an issued session', async () => {
  let row: any;
  const match = (where: Record<string,unknown>) => row && Object.entries(where).every(([field,value]) => {
    if (value instanceof Date) return row[field]?.getTime() === value.getTime();
    if (value && typeof value === 'object' && 'gt' in value) return row[field] > (value.gt as Date);
    return row[field] === value;
  });
  const db = {
    portalUser: {
      create: ({ data }: any) => { row = { id: 'user', ...data }; return row; },
      findFirst: ({ where }: any) => match(where) ? row : null,
      findMany: ({ where }: any) => match(where) ? [row] : [],
      updateMany: ({ where, data }: any) => match(where) ? (Object.assign(row, data), { count: 1 }) : { count: 0 },
      update: ({ data }: any) => Object.assign(row, data),
    },
    portalShare: { findMany: () => [] },
    $transaction: (run: any) => run(db), $queryRawUnsafe: vi.fn(),
  };
  const service = createPortalAccountService(db as never, db as never);
  const app = Fastify();
  await registerPortalAccountRoutes(app, service);
  const email = 'buyer@company.org';
  const password = 'buyer-selected-passphrase';
  const { inviteToken } = await service.inviteUser('tenant', 'admin', { accountId: 'customer', email });
  const redeem = () => app.inject({ method: 'POST', url: '/portal/invite/accept', payload: { inviteToken, password } });
  expect((await redeem()).statusCode).toBe(200);
  expect(row.passwordHash).not.toEqual(password);
  expect((await redeem()).statusCode).toBe(404);
  const login = await app.inject({ method: 'POST', url: '/portal/auth/login', payload: { email, password } });
  expect(login.statusCode).toBe(200);
  const headers = { authorization: 'Bearer ' + login.json().data.token };
  const reads = vi.fn(async () => Response.json({ data: [{ id: 'record' }] }));
  vi.stubGlobal('fetch', reads);
  for (const section of ['orders','invoices','tickets']) {
    const result = await app.inject({ method: 'GET', url: '/portal/' + section, headers });
    expect(result.json().data).toEqual([{ id: 'record' }]);
  }
  await service.disableUser('tenant', 'user');
  expect((await app.inject({ method: 'GET', url: '/portal/orders', headers })).statusCode).toBe(401);
  expect(reads).toHaveBeenCalledTimes(3);
  await app.close();
});
