import {afterEach,expect,it,vi} from 'vitest';
import {startJourneyEnrollmentConsumer} from '../journey-enrollment.consumer.js';
import {advanceEnrollment} from '../../services/journey-engine.js';
import {evaluateConditions} from '../trigger.consumer.js';

const hooks=vi.hoisted(()=>new Map<string,(value:unknown)=>Promise<void>>());
vi.mock('@nexus/kafka',async importOriginal=>{
  const original=await importOriginal<typeof import('@nexus/kafka')>();
  return {...original,NexusConsumer:class{
    on(name:string,fn:(value:unknown)=>Promise<void>){hooks.set(name,fn);}
    async start(){}
    async subscribe(){}
  }};
});
afterEach(()=>{hooks.clear();vi.useRealTimers();vi.unstubAllEnvs();});

it('uses stage and amount rules consistently for UI strings and decimal payloads',()=>{
  const filter={rules:[{field:'newStageId',operator:'eq',value:'review'},{field:'amount',operator:'gte',value:'500'}]};
  expect(evaluateConditions(filter,{newStageId:'review',amount:'550.00'})).toBe(true);
  expect(evaluateConditions(filter,{newStageId:'lost',amount:800})).toBe(false);
  expect(evaluateConditions({rules:[{field:'amount',operator:'unsupported'}]},{amount:800})).toBe(false);
});

it('runs the stage event through enrollment, replay, branch, wait, pause, resume and one owner notification',async()=>{
  vi.useFakeTimers();
  vi.stubEnv('AUTOMATION_MAX_CAUSATION_DEPTH','5');
  const journey={id:'j',status:'ACTIVE',entityType:'deal',entryTrigger:{event:'deal.stage_changed',
    conditions:[{field:'newStageId',operator:'eq',value:'review'}]},exitCriteria:{},
    steps:[
      {id:'branch',type:'BRANCH',branches:[{condition:{field:'amount',operator:'gte',value:500},nextStepId:'wait'},
        {condition:'default',nextStepId:'exit'}]},
      {id:'wait',type:'WAIT',config:{delayHours:1},nextStepId:'notify'},
      {id:'notify',type:'ACTION',config:{action:'notify'},nextStepId:'done'},
      {id:'done',type:'GOAL'},{id:'exit',type:'EXIT'},
    ]};
  const commandJourney={findMany:vi.fn().mockResolvedValueOnce([journey]).mockRejectedValueOnce(Error('try again')).mockResolvedValue([journey]),
    findFirst:vi.fn().mockResolvedValue(journey)};
  let row:Record<string,unknown>|undefined;
  const commandJourneyEnrollment={
    upsert:vi.fn(async({create})=>row??=create),
    findUnique:vi.fn(async()=>({...row,journey})),
    update:vi.fn(async({data})=>Object.assign(row!,data)),
    updateMany:vi.fn(async({where,data})=>{
      if(row?.status!==where.status||where.resumeAt!==row?.resumeAt)return {count:0};
      Object.assign(row!,data);
      return {count:1};
    }),
  };
  const db={commandJourney,commandJourneyEnrollment} as never;
  const logger={warn:vi.fn()};
  const producer={publish:vi.fn().mockResolvedValue(undefined)};
  await startJourneyEnrollmentConsumer(db,producer as never,logger);
  const submit=hooks.get('deal.stage_changed')!;
  const event={type:'deal.stage_changed',tenantId:'tenant',eventId:'eventA',causationDepth:1,
    payload:{dealId:'deal',newStageId:'review',ownerId:'rep',amount:'900.00'}};
  await submit({...event,causationDepth:5});
  expect(commandJourney.findMany).not.toHaveBeenCalled();
  await submit({...event,payload:{...event.payload,newStageId:'other'}});
  expect(commandJourneyEnrollment.upsert).not.toHaveBeenCalled();
  await expect(submit(event)).rejects.toThrow('try again');
  await submit(event);
  await submit(event);
  const advance=()=>advanceEnrollment(db,producer as never,row!.id as string,logger,row!.resumeAt as Date);
  await advance();
  expect(row).toMatchObject({currentStepId:'notify',resumeAt:new Date(Date.now()+3600000)});
  vi.advanceTimersByTime(3600000);
  journey.status='DRAFT';
  await advance();
  expect(row?.status).toBe('ACTIVE');
  journey.status='ACTIVE';
  await advance();
  await advance();
  expect(row?.status).toBe('COMPLETED');
  const calls=producer.publish.mock.calls.map(([,e])=>e);
  expect(calls.filter(e=>e.type==='journey.enrolled')).toHaveLength(1);
  expect(calls.filter(e=>e.type==='notification.requested')).toEqual([expect.objectContaining({
    tenantId:'tenant',rootEventId:'eventA',causationDepth:2,payload:expect.objectContaining({recipientId:'rep'})})]);
});
