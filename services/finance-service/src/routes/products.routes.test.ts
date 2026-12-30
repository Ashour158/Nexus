import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { registerProductsRoutes } from './products.routes.js';
import { productFactory } from '../test/factories/product.factory.js';

vi.mock('@nexus/cache', () => ({
  NexusCache: class {
    async cacheAside<T>(
      _key: string,
      factory: () => Promise<T>
    ): Promise<T> {
      return factory();
    }

    async invalidatePattern(): Promise<void> {}
    async del(): Promise<void> {}
  },
}));

const PRODUCT_ID = 'cproduct0000000000000001';

function createMockPrisma() {
  return {
    product: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    priceTier: {
      findMany: vi.fn(),
      deleteMany: vi.fn(),
      create: vi.fn(),
    },
    $transaction: vi.fn(async (fn: unknown) => (typeof fn === 'function' ? fn() : fn)),
    $disconnect: vi.fn(),
  };
}

function createTestApp(prisma: ReturnType<typeof createMockPrisma>, permissions = ['*']) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    (request as any).user = { tenantId: 'ten_test', sub: 'usr_test', email: 'test@example.com', roles: permissions.includes('*') ? ['ADMIN'] : ['REP'], permissions };
  });
  registerProductsRoutes(app, prisma as any);
  return app;
}

describe('products routes', () => {
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    prisma = createMockPrisma();
  });

  it('GET /api/v1/products returns paginated list', async () => {
    const app = createTestApp(prisma);
    prisma.product.count.mockResolvedValue(0);
    prisma.product.findMany.mockResolvedValue([]);

    const res = await app.inject({ method: 'GET', url: '/api/v1/products' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
    expect(body.data.data).toEqual([]);
  });

  it('POST /api/v1/products creates product', async () => {
    const app = createTestApp(prisma);
    prisma.product.findFirst.mockResolvedValue(null);
    prisma.product.create.mockResolvedValue(productFactory());

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/products',
      payload: {
        sku: 'SKU-TEST',
        name: 'Test Product',
        type: 'PHYSICAL',
        currency: 'USD',
        listPrice: 100,
        taxable: true,
        isActive: true,
        priceTiers: [],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
  });

  it('enforces base currency, cost precision, price floors and sales dates on the catalog API', async () => {
    const app = createTestApp(prisma);
    const url = '/api/v1/products';
    const base = { sku: 'FILT', name: 'Filter', currency: 'USD', listPrice: 90, type: 'PHYSICAL', taxable: false,
      cost: 45.125, pricingRules: [{ type: 'FLOOR', floors: { DEFAULT: 70, SMB: 80 } }] };
    prisma.product.create.mockImplementation(async ({ data }) => data);
    try {
      for (const change of [
        { listPrice: 80.125 }, { cost: 45.1234 }, { listPrice: 79 }, { pricingRules: [{ type: 'FLOOR', floors: { DEFAULT: -1 } }] },
        { customFields: { salesStart: '2030-01-01', salesEnd: '2029-12-31' } },
      ]) {
        expect((await app.inject({ method: 'POST', url, payload: { ...base, ...change } })).statusCode).toBe(422);
      }
      expect(prisma.product.create).not.toHaveBeenCalled();
      const result = await app.inject({ method: 'POST', url, payload: base });
      expect(result.statusCode, result.body).toBe(201);
      expect(result.json().data).toMatchObject({ taxable: false, type: 'PHYSICAL', pricingRules: base.pricingRules });
      prisma.product.findFirst.mockResolvedValue({ ...base, customFields: { salesStart: '2031-02-01' } });
      const edit = (payload: object) => app.inject({ method: 'PATCH', url: url + '/' + PRODUCT_ID, payload });
      expect((await edit({ listPrice: 50 })).statusCode).toBe(422);
      expect((await edit({ customFields: { salesEnd: '2030-01-01' } })).statusCode).toBe(422);
      expect(prisma.product.update).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('GET /api/v1/products/:id returns product', async () => {
    const app = createTestApp(prisma);
    prisma.product.findFirst.mockResolvedValue(productFactory({ id: PRODUCT_ID }));

    const res = await app.inject({ method: 'GET', url: `/api/v1/products/${PRODUCT_ID}` });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
    expect(body.data.id).toBeDefined();
  });

  it('stores local offers, protects costs and rejects an unauthorized or duplicate price', async () => {
    const editor = createTestApp(prisma);
    const rep = createTestApp(prisma,['products:read']);
    const price = {currency:'KWD', listPrice:35.125, floor:30, cost:20, salesStart:'2026-01-01'};
    const product = {id:PRODUCT_ID,sku:'SKU', name:'Care',currency:'USD',listPrice:100,cost:62,
      customFields:{currencyPrices:[price],category:'Service'}};
    const path = '/api/v1/products';
    prisma.product.create.mockImplementation(async ({data})=>data);
    const saved = await editor.inject({method:'POST',url:path,payload:product});
    expect(saved.statusCode,saved.body).toBe(201);
    expect(saved.json().data.customFields.currencyPrices).toEqual([price]);
    prisma.product.findFirst.mockResolvedValue(product);
    prisma.product.findMany.mockResolvedValue([product]);
    prisma.product.count.mockResolvedValue(1);
    const url = path + '/' + PRODUCT_ID;
    for (const row of [(await rep.inject(path)).json().data.data[0],(await rep.inject(url)).json().data]) {
      expect(row.cost).toBeNull();
      expect(row.customFields.currencyPrices).toEqual([{currency:'KWD', listPrice:35.125, salesStart:'2026-01-01'}]);
    }
    expect((await editor.inject(url)).json().data.customFields.currencyPrices).toEqual([price]);
    const payload = {customFields:{currencyPrices:[price,price]}};
    expect((await rep.inject({method:'PATCH',url,payload})).statusCode).toBe(403);
    expect((await editor.inject({method:'PATCH',url,payload})).statusCode).toBe(422);
    expect(prisma.product.update).not.toHaveBeenCalled();
    await editor.inject({method:'PATCH',url,payload:{customFields:{category:'New'}}});
    expect(prisma.product.update).toHaveBeenCalledWith(expect.objectContaining({
      data:expect.objectContaining({ customFields:{category:'New',currencyPrices:[price]} }),
    }));
    await editor.close();
    await rep.close();
  });
});
