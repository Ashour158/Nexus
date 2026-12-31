import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerKitsRoutes } from './kits.routes.js';

it('uses active local offers for required components only and keeps cost data private', async () => {
  const app = Fastify();
  app.addHook('preHandler', async request => {
    Object.assign(request, { user: { sub: 'staff', tenantId: 'tenant', permissions: ['*'], roles: ['ADMIN'] } });
  });
  const items = [{ productId: 'a', quantity: 2 }, { productId: 'b', isOptional: true }];
  const products = [
    { id: 'a', currency: 'USD', listPrice: 10, isActive: true, customFields: { currencyPrices: [
      { currency: 'EGP', listPrice: 415, cost: 100, floor: 350 },
      { currency: 'EUR', listPrice: 11, cost: 5, floor: 6, salesEnd: '2000-01-01' },
    ] } },
    { id: 'b', currency: 'EGP', listPrice: 30, isActive: true },
  ];
  const tx = {
    product: { findMany: vi.fn().mockResolvedValue(products) },
    productKit: {
      findMany: vi.fn().mockResolvedValue([{ items }]),
      create: vi.fn(async ({ data }) => ({ id: 'kit', ...data })),
    },
    outboxMessage: { create: vi.fn().mockResolvedValue({}) },
  };
  await registerKitsRoutes(app, { ...tx, $transaction: (fn: (db: typeof tx) => unknown) => fn(tx) } as never);
  const url = '/api/v1/product-kits';
  try {
    const payload = { name: 'Bundle', currency: 'EGP', listPrice: 1, items };
    const response = await app.inject({ method: 'POST', url, payload });
    expect(response.json().data?.listPrice, response.body).toBe('830');
    expect(tx.product.findMany).toHaveBeenCalledWith({ where: { tenantId: 'tenant', isActive: true, id: { in: ['a', 'b'] } } });
    const responseList = await app.inject({ method: 'GET', url });
    expect(responseList.json().data[0].items[0].product.customFields.currencyPrices).toEqual([{ currency: 'EGP', listPrice: 415 }]);
    for (const bad of [{ currency: 'EUR', items: [items[0]] }, { items: [items[1]] }, { items: [items[0], items[0]] }]) {
      const result = await app.inject({ method: 'POST', url, payload: { ...payload, ...bad } });
      expect(result.statusCode).toBe(422);
    }
    expect(tx.outboxMessage.create).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});

it('reprices catalog kits, preserves managed prices, clears optional fields and rejects excess precision', async () => {
  const app = Fastify();
  app.addHook('preHandler',async req=>{Object.assign(req,{user:{sub:'staff',tenantId:'t',permissions:['*'],roles:['ADMIN']}});});
  const kit={id:'kit',name:'Set',currency:'USD',allowItemOverride:true,listPrice:20,items:[{productId:'p',quantity:2}]};
  const product={id:'p',currency:'USD',isActive:true,listPrice:12};
  const update=vi.fn(async ({data})=>({...kit,...data}));
  const tx={
    $queryRaw:vi.fn(), product:{findMany:vi.fn().mockResolvedValue([product])},
    productKit:{findFirst:vi.fn().mockResolvedValue(kit),update,
      findMany:vi.fn().mockResolvedValue([kit,{...kit,allowItemOverride:false}])},
    outboxMessage:{create:vi.fn().mockResolvedValue({})},
  };
  await registerKitsRoutes(app,{...tx,$transaction:(fn:(db:typeof tx)=>unknown)=>fn(tx)} as never);
  const url='/api/v1/product-kits';
  try {
    const list=(await app.inject({method:'GET',url})).json().data;
    expect(list[0]).toMatchObject({listPrice:'24',pricingMode:'COMPONENTS'});
    expect(list[1]).toMatchObject({listPrice:20,pricingMode:'MANAGED'});
    const cleared=await app.inject({method:'PATCH',url:url+'/kit',payload:{sku:null,description:null}});
    expect(cleared.json().data).toMatchObject({sku:null,description:null});
    for (const invalid of [{listPrice:1.234},{items:[{productId:'p',unitPrice:0.007}]}]){
      const result=await app.inject({method:'POST',url,payload:{...kit,allowItemOverride:false,...invalid}});
      expect(result.statusCode).toBe(422);
    }
    product.isActive=false;
    expect((await app.inject({method:'GET',url})).json().data[0].listPrice).toBeNull();
  } finally { await app.close(); }
});
