import { afterEach, expect, it, vi } from 'vitest';
import { createTransitionsService } from '../services/transitions.service.js';
vi.mock('../request-context.js', () => ({ alsStore: { get: () => 'tenant' } }));

function fixture(active = true) {
  const create = vi.fn(async ({data}) => data);
  const publish = vi.fn();
  const prisma = {
    playbook: { findFirst: async () => ({ isActive: active }) },
    blueprintRecordState: { findFirst: async () => null, create },
    blueprintTransition: { findFirst: async () => ({
      id: 't', playbookId: 'p', fromStageId: 'a', toStageId: 'b',
      beforeConditions: { allowedRoles: ['SALES_REP'], criteria: [{ type: 'min_value', field: 'amount', minValue: 10 }] },
    }) },
  };
  const service = createTransitionsService(prisma as never, {publish} as never, console);
  const run = (role = 'SALES_REP') => service.performTransition('deal','record',{ transitionId:'t',data:{amount:100} },
    { authorization:'Bearer test', roles:[role], userId:'actor' });
  return {create, publish, run};
}
afterEach(() => { vi.unstubAllGlobals(); });

it('checks the stored record and signed-in role before mutating history or publishing', async () => {
  const {create,publish,run} = fixture();
  const response = (amount: number) => Response.json({success:true,data:{id:'record',tenantId:'tenant',amount}});
  const fetch = vi.fn().mockResolvedValueOnce(response(1)).mockResolvedValueOnce(response(20));
  vi.stubGlobal('fetch',fetch);
  await expect(run('READ_ONLY')).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  await expect(run()).rejects.toThrow('criteria');
  expect(create).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  await expect(run()).resolves.toMatchObject({state:{currentStageId:'b'}});
  expect(create).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenCalledOnce();
});

it('blocks actions on deactivated playbooks', async () => {
  const {create,publish,run} = fixture(false);
  await expect(run()).rejects.toMatchObject({statusCode:409});
  expect(create).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

it('does not publish completion after losing a concurrent transition', async () => {
  const {create,publish,run} = fixture();
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(Response.json({
    success:true,data:{id:'record',tenantId:'tenant',amount:20},
  })));
  create.mockRejectedValueOnce({code:'P2002'});
  await expect(run()).rejects.toMatchObject({statusCode:409});
  expect(publish).not.toHaveBeenCalled();
});

it.each([404,503])('refuses unavailable records (%s)', async status => {
  const {create,publish,run} = fixture();
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('',{status})));
  await expect(run()).rejects.toMatchObject({statusCode:status});
  expect(create).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});
