import { afterEach, expect, it, vi } from 'vitest';
import { leadDirectory, previewLeadRoute } from '../lead-routing.js';

afterEach(() => vi.unstubAllGlobals());

it('routes to seller 101 and falls back when that member is unavailable', async () => {
  const members = Array.from({length:101},(_,i)=>({id:String(i+1),isActive:true}));
  vi.stubGlobal('fetch', async (url: URL) => {
    const page = Number(url.searchParams.get('page'));
    return Response.json({success:true,data:{totalPages:2,data:members.slice((page-1)*100,page*100)}});
  });
  const db = {
    salesRep:{findMany:async()=>[]},
    assignmentRule:{findMany:async()=>['101','1'].map(id=>({id,assigneePool:[id],cursor:0,strategy:'ROUND_ROBIN'}))},
  } as unknown as Parameters<typeof previewLeadRoute>[0];
  const owner=async()=> (await previewLeadRoute(db,'tenant',{},await leadDirectory('fixture')))?.userId;
  expect(await owner()).toBe('101');
  members[100].isActive=false;
  expect(await owner()).toBe('1');
  members[0].isActive=false;
  expect(await owner()).toBeUndefined();
});
