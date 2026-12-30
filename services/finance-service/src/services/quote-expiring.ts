import { createHash } from 'node:crypto';
import { TOPICS } from '@nexus/kafka';
import type { FinancePrisma } from '../prisma.js';

export const OUTBOX_MUTATION_PUBLISHES = [{ topic: TOPICS.QUOTES, eventType: 'quote.expiring' }] as const;

// One reminder per tenant, quote and actual expiry. Repeated sweeps and
// overlapping workers share a durable outbox identity. A changed expiry
// receives a separate reminder. Do not put contact emails on the event bus.
export async function queueExpiringQuotes(db: FinancePrisma, tenantId: string, now: Date) {
  const until = new Date(now.getTime() + 86_400_000);
  let after: string | undefined;
  let queued = 0;
  for (;;) {
    const batch = await db.quote.findMany({
      where: { tenantId, status: { in: ['SENT','VIEWED'] }, archivedAt: null, supersededById: null,
        OR: [{ validUntil: { gt: now, lte: until } }, { expiresAt: { gt: now, lte: until } }],
        ...(after ? { id: { gt: after } } : {}) },
      select: { id:true }, take:100, orderBy:{id:'asc'},
    });
    for (const {id} of batch) {
      queued += await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "Quote" WHERE "tenantId"=${tenantId} AND id=${id} FOR UPDATE`;
        const q=await tx.quote.findFirst({where:{tenantId,id,archivedAt:null,supersededById:null,status:{in:['SENT','VIEWED']}},
          select:{quoteNumber:true, ownerId:true, accountId:true, contactId:true, dealId:true, validUntil:true, expiresAt:true}});
        if(!q) return 0;
        const due = Math.min(q.validUntil?.getTime() ?? Infinity, q.expiresAt?.getTime() ?? Infinity);
        if(due <= now.getTime() || due > until.getTime())return 0;
        const eventId = createHash('sha256').update(JSON.stringify([tenantId,'quote.expiring',id,due])).digest('hex');
        const result = await tx.outboxMessage.createMany({skipDuplicates:true,data:[{
          id:eventId, tenantId, ...OUTBOX_MUTATION_PUBLISHES[0], aggregateId:id, aggregateType:'quote', key:id,
          correlationId:eventId,
          headers:{source:'finance-service',tenantId,eventType:'quote.expiring'},
          payload:{quoteId:id,quoteNumber:q.quoteNumber,ownerId:q.ownerId,accountId:q.accountId,
            dealId:q.dealId,contactId:q.contactId,expiresAt:new Date(due).toISOString()},
        }]});
        return result.count;
      });
    }
    if (batch.length<100) return queued;
    after = batch[batch.length-1].id;
  }
}
