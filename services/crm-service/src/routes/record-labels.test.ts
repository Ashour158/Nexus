import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerRecordVisibility } from './record-visibility.routes.js';

const team = vi.hoisted(() => new Set(['manager', 'rep']));
vi.mock('../lib/team-resolver.js', () => ({
  resolveTeamMemberIds: async () => Array.from(team),
}));
vi.mock('../lib/sharing.js', () => ({
  filterReadableRecords: async (_db: unknown, _tenant: string, _user: unknown, _module: string, rows: {id:string}[]) =>
    rows.filter(row => row.id !== 'private'),
}));

async function query(permissions: string[], blocked: string[] = []) {
  const app = Fastify();
  app.addHook('onRequest', async request => {
    request.user = { sub:'manager', tenantId:'one', roles:['SALES_MANAGER'], permissions } as never;
  });
  const findMany = vi.fn(async ({where}: {where:{AND: Array<{ownerId?: {in?: string[]}}>}}) => [
    {id:'readable', ownerId:'rep', firstName:'Finance', lastName:'Contact'},
    {id:'private', ownerId:'rep', firstName:'Private', lastName:'Person'},
  ].filter(row => where.AND[0]?.ownerId?.in?.includes(row.ownerId) ?? true));
  registerRecordVisibility(app, {
    contact: {findMany},
    manualShare: {findMany: async () => []},
    fieldPermission: {findMany: async () => blocked.map(field => ({field,canRead:false}))},
  } as never);
  try {
    const res = await app.inject({url:'/api/v1/contacts/reference-labels?ids=readable,private'});
    return {res, findMany};
  } finally {
    await app.close();
  }
}

it('enforces contact grants independently of account grants', async () => {
  const {res,findMany} = await query(['accounts:read']);
  expect(res.statusCode).toBe(403);
  expect(findMany).not.toHaveBeenCalled();
});

it('limits the projection to readable tenant/team records and unmasked name fields', async () => {
  const {res,findMany} = await query(['contacts:read:team'], ['firstName']);
  expect(res.statusCode, res.payload).toBe(200);
  expect(res.headers['cache-control']).toContain('no-store');
  expect(res.json()).toEqual({success:true,data:[{id:'readable',name:'Contact'}]});
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: {tenantId:'one',id:{in:['readable','private']},deletedAt:null,AND:[{ownerId:{in:['manager','rep']}}]},
  }));
});

it('removes former reports immediately after the hierarchy changes', async () => {
  team.delete('rep');
  try {
    const {res,findMany} = await query(['contacts:read:team']);
    expect(res.statusCode, res.payload).toBe(200);
    expect(res.json()).toEqual({success:true,data:[]});
  } finally { team.add('rep'); }
});

it('omits identifiers when the name is entirely masked', async () => {
  const {res,findMany} = await query(['contacts:read'], ['firstName','lastName']);
  expect(res.json()).toEqual({success:true,data:[]});
  expect(findMany).not.toHaveBeenCalled();
});
