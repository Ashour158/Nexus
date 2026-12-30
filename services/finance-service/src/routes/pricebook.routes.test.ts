import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerPriceBookRoutes } from './pricebook.routes.js';

const product = {productId:'c'+'a'.repeat(24),unitPrice:42};
const input = {name:'Pilot',currency:'USD',isDefault:true,entries:[product]};

async function fixture() {
  const app = Fastify();
  app.addHook('preHandler',async req => {
    req.user = {tenantId:'one',sub:'actor',permissions:['*']} as never;
  });
  const tx = {
    $executeRaw:vi.fn(),
    product:{ count:vi.fn(async()=>1) },
    priceBook:{
      updateMany:vi.fn(), create:vi.fn(async()=>({id:'pb',name:'Pilot'})),
      findFirst:vi.fn(async()=>({id:'pb',currency:'USD',name:'Pilot'})),
      update:vi.fn(async()=>({id:'pb',name:'Pilot'})),
    },
    outboxMessage:{create:vi.fn().mockResolvedValue({})},
  };
  const db = { $transaction:vi.fn(async (run:(client:typeof tx)=>Promise<unknown>)=>run(tx)) };
  await registerPriceBookRoutes(app, db as never);
  const path='/api/v1/price-books';
  const create=(payload:object)=>app.inject({method:'POST',url:path,payload});
  return {app,tx,db,path,create};
}

it('validates tiers, dates, products and monetary precision before clearing the default',async()=>{
  const {app,tx,create,path}=await fixture();
  try {
    for (const payload of [
      {...input,entries:[product,product]},
      {...input,entries:[{...product,unitPrice:1.111}]},
      {...input,validFrom:'2027-02-01',validTo:'2027-01-01'},
    ]) expect((await create(payload)).statusCode).toBe(422);
    tx.product.count.mockResolvedValueOnce(0);
    expect((await create(input)).statusCode).toBe(422);
    expect((await app.inject({method:'PATCH',url:path+'/pb',payload:{currency:'EUR'}})).statusCode).toBe(422);
    expect(tx.priceBook.updateMany).not.toHaveBeenCalled();
    expect(tx.outboxMessage.create).not.toHaveBeenCalled();
  } finally {await app.close();}
});

it('writes catalog and event in the same transaction and surfaces an unavailable outbox',async()=>{
  const {app,tx,create,path,db}=await fixture();
  try {
    expect((await create(input)).statusCode).toBe(201);
    expect((await app.inject({method:'PATCH',url:path+'/pb',payload:{name:'New'}})).statusCode).toBe(200);
    tx.outboxMessage.create.mockRejectedValueOnce(new Error('offline'));
    expect((await app.inject({method:'DELETE',url:path+'/pb'})).statusCode).toBe(500);
    expect(tx.outboxMessage.create.mock.calls.map(([arg])=>arg.data.eventType)).toEqual([
      'pricebook.created','pricebook.updated','pricebook.deleted',
    ]);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(3);
    expect(db.$transaction).toHaveBeenCalledTimes(3);
  } finally {await app.close();}
});
