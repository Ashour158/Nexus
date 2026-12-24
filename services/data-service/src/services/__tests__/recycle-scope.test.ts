import { expect, it, vi } from 'vitest';
import { createRecycleService } from '../recycle.service.js';

it('counts under the same ownership filter as the page and never sends raw snapshots to reps', async () => {
  const bin = {
    count:vi.fn().mockResolvedValue(1),
    findMany:vi.fn().mockResolvedValue([{id:'item',recordSnapshot:{name:'Company',amount:42,phone:'private'}}]),
    findFirst:vi.fn().mockResolvedValue(null),
  };
  const service = createRecycleService({recycleBinItem:bin} as never);
  const page = await service.listBin('tenant','accounts',1,20,'seller');
  const scope = {tenantId:'tenant',recordSnapshot:{path:['ownerId'],equals:'seller'}};
  expect(bin.findMany.mock.calls[0][0].where).toMatchObject(scope);
  expect(bin.count.mock.calls[0][0].where).toMatchObject(scope);
  expect(page.data[0].recordSnapshot).toEqual({name:'Company'});
  await service.restore('tenant','item',undefined,'seller');
  expect(bin.findFirst.mock.calls[0][0].where).toMatchObject(scope);
});
