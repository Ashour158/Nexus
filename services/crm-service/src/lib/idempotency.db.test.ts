import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../node_modules/.prisma/crm-client/index.js';
import { withIdempotency } from './idempotency.js';

const url=process.env.QA_CRM_DATABASE_URL;

it.skipIf(!url)('reserves one CRM create across workers and restricts replay to the original request',async()=>{
  const target=new URL(url!);
  if (target.hostname!=='127.0.0.1' || !/^\/qa_[a-z0-9_]+$/.test(target.pathname)) throw Error('Expected local QA database');
  const db=new PrismaClient({datasources:{db:{url}}});
  const tenantId=randomUUID();
  const key=randomUUID();
  const request={
    method:'POST',routeOptions:{url:'/contacts'},headers:{'idempotency-key':key},
    user:{sub:'rep',tenantId,accessVersion:1},body:{name:'Account',contact:'First'},
  };
  const result={statusCode:201,body:{id:randomUUID()}};
  const write=vi.fn(async()=>result);
  const run=(overrides:object={})=>withIdempotency(db as never,{...request,...overrides} as never,tenantId,write);
  try {
    const raced=await Promise.allSettled(Array.from({length:10},()=>run()));
    expect(raced.some(row=>row.status==='fulfilled')).toBe(true);
    for(const row of raced){
      if(row.status==='fulfilled')expect(row.value).toEqual(result);
      else expect(row.reason).toMatchObject({code:'REQUEST_PENDING'});
    }
    expect(await run({body:{contact:'First',name:'Account'}})).toEqual(result);
    for (const change of [
      {user:{...request.user,sub:'colleague'}}, {user:{...request.user,accessVersion:2}},
      {routeOptions:{url:'/leads'}}, {body:{name:'New buyer'}},
    ]) await expect(run(change)).rejects.toMatchObject({code:'REQUEST_KEY_CONFLICT'});
    expect(write).toHaveBeenCalledTimes(1);
    expect(await db.idempotencyKey.count({where:{tenantId}})).toBe(1);
    const legacy=randomUUID();
    await db.idempotencyKey.create({data:{tenantId,key:tenantId+':'+legacy,statusCode:201,response:{id:'legacy'}}});
    await expect(run({headers:{'idempotency-key':legacy}})).rejects.toMatchObject({code:'REQUEST_KEY_CONFLICT'});
    const invalid={headers:{'idempotency-key':randomUUID()}};
    write.mockRejectedValueOnce({statusCode:422});
    await expect(run(invalid)).rejects.toMatchObject({statusCode:422});
    expect(await run(invalid)).toEqual(result);
    const unknown={headers:{'idempotency-key':randomUUID()}};
    write.mockRejectedValueOnce(new Error('lost acknowledgement'));
    await expect(run(unknown)).rejects.toThrow('lost acknowledgement');
    await expect(run(unknown)).rejects.toMatchObject({code:'REQUEST_PENDING'});
  }finally{
    await db.idempotencyKey.deleteMany({where:{tenantId}});
    await db.$disconnect();
  }
});
