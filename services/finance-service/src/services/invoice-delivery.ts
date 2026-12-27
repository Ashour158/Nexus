import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { FinancePrisma } from '../prisma.js';

// Only a deployment-configured HTTPS adapter can receive invoice references.
// The adapter owns account-to-verified-recipient resolution and durable
// deduplication. Never forward user credentials or accept a destination URL.
export function deliveryConfig() {
  const url = process.env.INVOICE_DELIVERY_URL;
  const secret = process.env.INVOICE_DELIVERY_SECRET;
  if (!url || !secret || secret.trim().length < 32) return null;
  try {
    const endpoint = new URL(url);
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash) return null;
    return { url, secret };
  } catch { return null; }
}

const receiptSchema = z.object({
  key: z.string(), nonce: z.string(), state:z.enum(['QUEUED','FAILED','DELIVERED']),
  reference: z.string().trim().min(1).max(200),
});
const history = z.object({
  state:z.enum(['SUBMITTING','QUEUED','DELIVERED','FAILED','UNKNOWN']),
  attempt:z.string(), updatedAt:z.string(), actor:z.string(), reference:z.string().optional(),
});
type Delivery = z.infer<typeof history>;
// Only expose the delivery outcome, never provider or internal audit identifiers.
export function deliveryView(value:unknown) {
  const parsed=history.safeParse(value);
  if (!parsed.success) return null;
  return { state:parsed.data.state, updatedAt:parsed.data.updatedAt };
}

type Adapter = NonNullable<ReturnType<typeof deliveryConfig>>;

export async function deliverInvoice(prisma:FinancePrisma, adapter:Adapter, tenantId:string, id:string, actor:string, send=fetch) {
  // Never hold a transaction while waiting for a network acknowledgement.
  const claim = await prisma.$transaction(async tx=>{
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE "tenantId" = ${tenantId} AND id = ${id} FOR UPDATE`;
    const invoice = await tx.invoice.findFirst({where:{tenantId,id},select:{
      accountId:true, status:true, sentAt:true, customerDelivery:true,
    }});
    if (!invoice?.sentAt || !['SENT','OVERDUE','PARTIAL','PAID'].includes(invoice.status)) return null;
    const previous = invoice.customerDelivery == null ? null : history.parse(invoice.customerDelivery);
    if (previous?.state==='DELIVERED' || (previous?.state==='SUBMITTING' &&
        Date.now()-Date.parse(previous.updatedAt)<30000)) return {current:previous};
    const attempt=randomUUID();
    const entry:Delivery={state:'SUBMITTING',attempt,actor,updatedAt:new Date().toISOString()};
    await tx.invoice.update({where:{id,tenantId},data:{customerDelivery:entry}});
    return {entry,accountId:invoice.accountId,check:previous?.state==='QUEUED'};
  });
  if (!claim) return null;
  if (claim.current) return claim.current;

  const key = createHash('sha256').update(JSON.stringify(['invoice-delivery-v1',tenantId,id])).digest('hex');
  const nonce = claim.entry.attempt;
  const body = JSON.stringify({tenantId,invoiceId:id,accountId:claim.accountId,key,nonce,
    action:claim.check ? 'status' : 'deliver'});
  const sign = (s:string) => createHmac('sha256',adapter.secret).update(s).digest();
  let result:Delivery={...claim.entry,state:'UNKNOWN'};
  try {
    const response=await send(adapter.url,{method:'POST',body,signal:AbortSignal.timeout(6000),redirect:'error',
      headers:{'Content-Type':'application/json','Idempotency-Key':key,
        'X-Nexus-Signature':sign('request.'+body).toString('hex')}});
    const raw=await response.text();
    const signature=response.headers.get('X-Nexus-Signature') ?? '';
    if (response.ok && raw.length<=4096 && /^[a-f0-9]{64}$/.test(signature) &&
        timingSafeEqual(sign('receipt.'+raw),Buffer.from(signature,'hex'))) {
      const receipt=receiptSchema.parse(JSON.parse(raw));
      if (receipt.nonce===nonce && receipt.key===key) {
        result={...claim.entry,state:receipt.state,reference:receipt.reference};
      }
    }
  } catch {
    // A lost acknowledgement is not a failure or permission to issue again.
  }
  result.updatedAt=new Date().toISOString();
  const saved=await prisma.invoice.updateMany({where:{tenantId,id,
    customerDelivery:{path:['attempt'],equals:nonce}},data:{customerDelivery:result}});
  return saved.count ? result : null;
}
