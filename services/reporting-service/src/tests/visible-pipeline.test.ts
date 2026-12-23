import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildFunnelReport } from '../lib/funnel-engine.js';
import { liveSales } from '../lib/crm-read/live.js';
import { visibleDeals } from '../lib/canonical-deals.js';

const from = new Date('2026-01-01T00:00:00Z');
const to = new Date('2026-02-01T00:00:00Z');
const base = { status: 'OPEN', stageId:'stage', createdAt:'2026-01-10', ownerId:'seller', probability:20 };
const data = [
  {...base,id:'one',currency:'KWD',amount:'1000.135'},
  {...base,id:'two',currency:'USD',amount:'5000'},
];
function fakeCRM() {
  const call = vi.fn(async (url:string) => Response.json({ data: url.endsWith('pipelines')
    ? [{stages:[{id:'stage',name:'Qualification'}]}] : {data,total:data.length} }));
  vi.stubGlobal('fetch', call);
  return call;
}
afterEach(() => vi.unstubAllGlobals());

describe('live sales analytics', () => {
  it('preserves the authorized view and never adds different currencies', async () => {
    const get = fakeCRM();
    const rows = await visibleDeals('Bearer viewer', from,to);
    const report = await buildFunnelReport({} as never,'tenant',from,to,undefined,rows);
    expect(report.stages.find(row=>row.stage==='Qualification')).toMatchObject({
      count:2,totalValue:0,nativeValues:{KWD:1000.135,USD:5000},
    });
    expect(get).toHaveBeenCalledWith(expect.stringContaining('deals?view=salesSnapshot&projection=report'),
      expect.objectContaining({headers:{authorization:'Bearer viewer'}}));
  });
  it('orders renamed stages by pipeline and leaves closed outcomes last', async () => {
    const pipelineStages = [
      {id:'won',name:'Signed',order:0,isWon:true},
      {id:'stage',name:'Qualification',order:2},
      {id:'start',name:'Intake',order:1},
    ];
    const report = await buildFunnelReport({} as never,'tenant',from,to,undefined,
      ['East','West'].map(name => ({...base,id:name,pipelineId:name,pipelineName:name,pipelineStages})));
    expect(report.stages.map(s => s.stage)).toEqual(['East · Intake','East · Qualification',
      'West · Intake','West · Qualification','East · Signed','West · Signed']);
  });
  it('serves native rows without a replica and respects the owner filter', async () => {
    fakeCRM();
    const params = {tenantId:'tenant',from,to,ownerId:'seller',pipelineId:null};
    const live = await liveSales('pipeline-value','Bearer viewer',params);
    expect(live.sections[0]?.rows).toEqual([
      {label:'Qualification · KWD',count:1,metric:'1000.135'},
      {label:'Qualification · USD',count:1,metric:'5000'},
    ]);
    const hidden=await liveSales('pipeline-value','Bearer viewer',{...params,ownerId:'other'});
    expect(hidden.sections[0]?.rows).toEqual([]);
  });
  it('does not fall back to broad business data on a failed scoped read', async () => {
    vi.stubGlobal('fetch',vi.fn(async()=>new Response(null,{status:403})));
    await expect(visibleDeals('Bearer viewer',from,to)).rejects.toThrow('Scoped CRM report unavailable');
  });
});
