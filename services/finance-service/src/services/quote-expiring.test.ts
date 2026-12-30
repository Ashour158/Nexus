import { expect, it, vi } from 'vitest';
import { queueExpiringQuotes } from './quote-expiring.js';
it('publishes a single owner reminder across competing sweeps, respecting earliest expiry and changes',async()=>{
  const rows = new Map();
  const now=new Date('2026-07-01T09:15:00Z');
  const quote={quoteNumber:'A1', ownerId:'owner', validUntil:new Date('2026-07-02T09:15:00Z'),expiresAt:new Date('2026-07-04Z')};
  const tx = { $queryRaw:vi.fn(), quote:{findFirst:vi.fn(async()=>quote)},
    outboxMessage:{createMany:vi.fn(async({data:[row]})=>{
      if(rows.has(row.id))return {count:0};
      rows.set(row.id,row);
      return {count:1};
    })} };
  const db={quote:{findMany:vi.fn(async()=>[{id:'q'}])},$transaction:(run:Function)=>run(tx)};
  const sweep=()=>queueExpiringQuotes(db as never,'tenant',now);
  const counts=await Promise.all([sweep(),sweep()]);
  expect(counts.sort()).toEqual([0,1]);
  expect([...rows.values()][0]).toMatchObject({tenantId:'tenant',eventType:'quote.expiring',
    payload:{ownerId:'owner',quoteId:'q',quoteNumber:'A1',expiresAt:quote.validUntil.toISOString()}});
  quote.expiresAt = new Date(now);
  expect(await sweep()).toBe(0);
  quote.expiresAt=new Date('2026-07-02T08:15:00Z');
  expect(await sweep()).toBe(1);
  tx.quote.findFirst.mockResolvedValueOnce(null as never);
  expect(await sweep()).toBe(0);
});
