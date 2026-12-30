import Fastify from 'fastify';
import { it, vi, expect, afterEach } from 'vitest';
import { registerMeetingsRoutes } from '../routes/meetings.routes.js';
import { registerActivitiesRoutes } from '../routes/activities.routes.js';

const provider = vi.hoisted(() => {
  const fn = vi.fn();
  vi.stubGlobal('fetch', fn);
  return fn;
});
vi.unstubAllGlobals();
vi.mock('../lib/record-write-guard.js', () => ({ guardRecordWrite: async () => ({ ok: true }) }));
vi.mock('../lib/access-context.js', () => ({ resolveSubordinateIds: async () => new Set() }));

const id = 'c123456789012345678901235';
const ownerId = 'c123456789012345678901234';
const source = {
  subject:'Customer visit', startDate:'2027-02-15T14:00:00.000Z', endDate:'2027-02-15T14:45:00.000Z',
  location:'Head office', attendees:['Buyer@example.test','buyer@example.test',' coworker@example.test '],
  customFields:{siteVisit:true, visitor:'Pat'}, reminderMinutes:10,
};

function fixture(initialActor = ownerId) {
  let record: Record<string, unknown>;
  const db = {
    activity: {
      create: vi.fn(async ({ data }) => record = { ...data, id, status:'PLANNED', updatedAt:new Date() }),
      findFirst: vi.fn(async () => record),
      update: vi.fn(async ({ data }) => record = { ...record, ...data, updatedAt:new Date() }),
    },
    outboxMessage: { create:vi.fn() },
    $transaction(run: (tx:unknown) => Promise<unknown>) { return run(this); },
  };
  const app = Fastify();
  let actor = initialActor;
  app.addHook('preHandler', async request => {
    request.user = {tenantId:'tenant', sub:actor, roles:[], permissions:['activities:create','activities:read:own','activities:update:own']} as never;
  });
  return { app, db, peer: () => { actor = 'someone'; } };
}

afterEach(() => { provider.mockReset(); });

it('captures a visit through the meeting and activity routes and protects the evidence after checkout', async () => {
  const { app, db, peer } = fixture();
  try {
    await registerMeetingsRoutes(app, db as never, {} as never);
    await registerActivitiesRoutes(app, db as never, {} as never);
    const base = '/api/v1/meetings';
    const activity = '/api/v1/activities/' + id;
    const post = (url:string, payload:object) => app.inject({method:'POST', url, payload});
    const patch = (payload:object) => app.inject({method:'PATCH', url:activity, payload});
    expect((await post(base, {...source, endDate:source.startDate})).statusCode).toBe(422);
    expect((await post(base, {...source, attendees:['bad address']})).statusCode).toBe(422);
    const created = await post(base, source);
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().data).toMatchObject({duration:45, attendees:['buyer@example.test','coworker@example.test']});
    expect((await patch({endDate:null})).statusCode).toBe(422);
    expect((await patch({status:'IN_PROGRESS',customFields:{visitArrival:'HQ'}})).statusCode).toBe(200);
    expect((await patch({location:'Replacement'})).statusCode).toBe(422);
    expect((await post(activity+'/complete',{outcome:'NO_SHOW'})).statusCode).toBe(422);
    const done = await post(activity+'/complete',{outcome:'FULFILLED', departure:'Lobby', brief:'Proposal requested'});
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().data).toMatchObject({status:'COMPLETED',duration:1,customFields:{
      visitor:'Pat', visitStart:expect.any(String),visitArrival:'HQ',visitDeparture:'Lobby',
      visitEnd:expect.any(String), completionBrief:'Proposal requested',
    }});
    expect((await patch({status:'PLANNED'})).statusCode).toBe(422);
    expect(db.outboxMessage.create).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(db.outboxMessage.create.mock.calls)).not.toContain('buyer@example.test');
    peer();
    expect((await app.inject(base+'/'+id)).statusCode).toBe(404);
  } finally { await app.close(); }
});

it('forwards only deduplicated attendees and public meeting details and requires provider acknowledgement', async () => {
  const { app, db } = fixture();
  try {
    await registerMeetingsRoutes(app, db as never, {} as never);
    const base = '/api/v1/meetings';
    await app.inject({method:'POST', url:base, payload:source});
    const sync = () => app.inject({method:'POST',url:base+'/'+id+'/sync', headers:{authorization:'Bearer fixture'}});
    const response = (data:object) => new Response(JSON.stringify({ success:true,data }),{headers:{'content-type':'application/json'}});
    provider.mockResolvedValueOnce(response({})).mockResolvedValueOnce(response({provider:'google',externalId:'calendar-event'}));
    expect((await sync()).statusCode).toBe(502);
    expect(db.activity.update).not.toHaveBeenCalled();
    const result = await sync();
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().data.meeting.externalCalendarEventId).toBe('calendar-event');
    const body = JSON.parse(provider.mock.calls[1]![1].body);
    expect(body).toMatchObject({attendees:[{email:'buyer@example.test'},{email:'coworker@example.test'}],
      reminderMinutes:10,location:'Head office', eventType:'meeting'});
    expect(body).not.toHaveProperty('customFields');
  } finally { await app.close(); }
});

it('filters activities for the signed-in legacy staff key without accepting arbitrary staff identifiers',async()=>{
  const {app,db,peer}=fixture();
  peer();
  const findMany=vi.fn().mockResolvedValue([]);
  Object.assign(db.activity,{findMany});
  try {
    await registerActivitiesRoutes(app,db as never,{} as never);
    const own=await app.inject({method:'GET',url:'/api/v1/activities?type=TASK&ownerId=someone'});
    expect(own.statusCode).toBe(200);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({tenantId:'tenant',ownerId:'someone'})}));
    const foreign=await app.inject({method:'GET',url:'/api/v1/activities?type=TASK&ownerId=someone-else'});
    expect(foreign.statusCode).toBeGreaterThanOrEqual(400);
    expect(findMany).toHaveBeenCalledTimes(1);
  } finally {await app.close();}
});

it('records visits for imported sellers and still checks links and other assignees', async () => {
  const ownerId = 'crm-SALES_REP';
  const { app, db } = fixture(ownerId);
  try {
    await registerActivitiesRoutes(app, db as never, {} as never);
    const post = (overrides: Record<string,unknown>) => app.inject({
      method: 'POST', url: '/api/v1/activities',
      payload: { ...source, type: 'MEETING', ownerId, entityType: 'QUOTE', entityId: id, ...overrides },
    });
    expect((await post({ ownerId: 'a/b' })).statusCode).toBe(422);
    expect((await post({ entityId: undefined })).statusCode).toBe(422);
    expect((await post({ ownerId: 'crm-PEER' })).statusCode).toBe(403);
    expect(db.activity.create).not.toHaveBeenCalled();
    const saved = await post({});
    expect(saved.statusCode, saved.body).toBe(201);
    expect(saved.json().data.ownerId).toBe(ownerId);
  } finally { await app.close(); }
});
