import { createHmac } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { FinancePrisma } from '../../prisma.js';
import { deliverInvoice, deliveryView } from '../invoice-delivery.js';

const adapter={url:'https://delivery.invalid',secret:'a'.repeat(32)};

function fixture(){
  const invoice={status:'SENT',sentAt:new Date(),accountId:'account',customerDelivery:null};
  const tx={
    $queryRaw:vi.fn(),
    invoice:{
      findFirst:vi.fn(async ({where})=>where.tenantId==='tenant'?invoice:null),
      update:vi.fn(async ({data})=>Object.assign(invoice,data)),
      updateMany:vi.fn(async ({data})=>{Object.assign(invoice,data);return {count:1};}),
    },
  };
  const db={...tx,$transaction:async (run:(t:typeof tx)=>unknown)=>run(tx)} as unknown as FinancePrisma;
  const received=new Set<string>();
  const sign=(s:string)=>createHmac('sha256',adapter.secret).update(s).digest('hex');
  function provider(...results:string[]){
    return vi.fn(async (_url:unknown,opts?:RequestInit)=>{
      const raw=String(opts?.body);
      const {nonce,key,action}=JSON.parse(raw);
      const state=results.shift();
      if (!state || new Headers(opts?.headers).get('X-Nexus-Signature')!==sign('request.'+raw)) throw new Error();
      if (state==='LOST' || state==='DELIVERED') received.add(key);
      if (state==='LOST') throw new Error('lost acknowledgement');
      if (state==='QUEUED' && action!=='deliver') throw new Error();
      const receipt=JSON.stringify({key,nonce,state:state==='FORGED'?'DELIVERED':state,reference:'receipt'});
      return new Response(receipt,{headers:{'X-Nexus-Signature':state==='FORGED'?'0'.repeat(64):sign('receipt.'+receipt)}});
    });
  }
  const deliver=(send:typeof fetch,tenant='tenant')=>deliverInvoice(db,adapter,tenant,'invoice','actor',send);
  return {deliver,provider,received,invoice};
}

it('recovers a signed failure and polls a queue without duplicate issuance or delivery',async()=>{
  const {provider,deliver,received,invoice}=fixture();
  const send=provider('FAILED','QUEUED','DELIVERED');
  const issued=invoice.sentAt;
  for (const state of ['FAILED','QUEUED','DELIVERED','DELIVERED']) {
    expect((await deliver(send))?.state).toBe(state);
  }
  const requests=send.mock.calls.map(([,options])=>JSON.parse(String(options?.body)));
  expect(requests.map(r=>r.action)).toEqual(['deliver','deliver','status']);
  expect(new Set(requests.map(r=>r.key)).size).toBe(1);
  expect(received.size).toBe(1);
  expect(invoice.sentAt).toBe(issued);
  expect(deliveryView(invoice.customerDelivery)).toEqual({state:'DELIVERED',updatedAt:expect.any(String)});
});
it('does not trust an unsigned success and reuses the key after a lost acknowledgement',async()=>{
  const {provider,deliver,received}=fixture();
  const send=provider('FORGED','LOST','DELIVERED');
  for(const state of ['UNKNOWN','UNKNOWN','DELIVERED']) expect((await deliver(send))?.state).toBe(state);
  expect(received.size).toBe(1);
});
it('rejects cross-tenant, draft and void invoice requests before contacting a provider',async()=>{
  const {provider,deliver,invoice}=fixture();
  const send=provider('DELIVERED');
  expect(await deliver(send,'other')).toBeNull();
  for (const status of ['DRAFT','VOID']) {
    invoice.status=status;
    expect(await deliver(send)).toBeNull();
  }
  expect(send).not.toHaveBeenCalled();
});
