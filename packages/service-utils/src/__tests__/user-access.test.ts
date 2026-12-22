import { afterEach, it, expect, vi } from 'vitest';
import {publishAccessState,checkUserAccess} from '../user-access.js';
vi.mock('../redis.js',()=>({createRedisClient:()=>{
  const values=new Map<string,string>();
  return {get:async(key:string)=>values.get(key),set:async(key:string,value:string)=>values.set(key,value)};
}}));
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals()});
it('rejects signed pre-suspension grants after suspension and after reactivation',async()=>{
  vi.stubEnv('REDIS_URL','test');
  const old={tenantId:'t',sub:'rep',accessVersion:0};
  await publishAccessState(old,true);
  expect(await checkUserAccess(old,'Bearer test')).toBe(true);
  await publishAccessState({...old,accessVersion:1},false,true);
  expect(await checkUserAccess(old,'Bearer test')).toBe(false);
  await publishAccessState({...old,accessVersion:2},true,true);
  expect(await checkUserAccess(old,'Bearer test')).toBe(false);
  expect(await checkUserAccess({...old,accessVersion:2},'Bearer test')).toBe(true);
});
it('requires a positive auth response on a cache miss',async()=>{
  vi.stubEnv('REDIS_URL','');
  vi.stubGlobal('fetch',vi.fn(async()=>new Response(null,{status:401})));
  expect(await checkUserAccess({tenantId:'t',sub:'old',accessVersion:0},'Bearer test')).toBe(false);
});
