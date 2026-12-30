import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerQuotesRoutes } from './quotes.routes.js';
import { allocateQuoteNumber } from '../services/quote-numbering.js';

it('restricts configuration and preserves the chosen starting sequence across first use', async () => {
  const app = Fastify();
  const roles = ['ADMIN'];
  app.addHook('preHandler', async request => {
    Object.assign(request, {user:{tenantId:'t',sub:'u',roles,permissions:['*']}});
  });
  const cfg = {tenantId:'t',prefix:'QUO',separator:'-',includeYear:true,resetYearly:true,
    lastYear:null as number|null,padding:5,nextSequence:1};
  const quote = {findFirst:vi.fn().mockResolvedValue(null),findMany:vi.fn().mockResolvedValue([])};
  const tx = {quote, quoteNumberConfig:{
    upsert:vi.fn(async () => ({...cfg})),
    update:vi.fn(async ({data}) => Object.assign(cfg,data)),
  }};
  const db = {$transaction: async (run:(t:typeof tx)=>unknown) => run(tx)};
  await registerQuotesRoutes(app,db as never,{} as never);
  const save = (nextSequence:number) => app.inject({method:'PUT',url:'/api/v1/quotes/config/numbering',payload:{prefix:'SA',nextSequence}});
  try {
    expect((await save(425)).statusCode).toBe(403);
    expect(tx.quoteNumberConfig.upsert).not.toHaveBeenCalled();
    roles.push('SUPER_ADMIN');
    expect((await save(425)).statusCode).toBe(200);
    const year = new Date().getUTCFullYear();
    expect(await allocateQuoteNumber(tx as never,'t')).toBe('SA-'+year+'-00425');
    expect(await allocateQuoteNumber(tx as never,'t')).toBe('SA-'+year+'-00426');
    expect((await save(425)).statusCode).toBe(409);
    quote.findFirst.mockResolvedValueOnce({id:'used'});
    expect((await save(500)).statusCode).toBe(409);
    expect(cfg.nextSequence).toBe(427);
    cfg.lastYear=year-1;
    expect(await allocateQuoteNumber(tx as never,'t')).toBe('SA-'+year+'-00001');
  } finally {await app.close();}
});
