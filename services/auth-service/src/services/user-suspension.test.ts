import { describe, expect, it, vi } from 'vitest';
import { publishAccessState } from '@nexus/service-utils';
import { createUsersService } from './users.service.js';
import { setKeycloakRealmUserEnabled } from '../lib/keycloak-admin.js';

vi.mock('../lib/keycloak-admin.js',()=>({setKeycloakRealmUserEnabled:vi.fn()}));
vi.mock('@nexus/service-utils',async original=>({...await original<typeof import('@nexus/service-utils')>(),publishAccessState:vi.fn(async()=>{})}));

function setup(keycloakId:string){
  const user={keycloakId,isActive:true,identitySyncPending:false,accessVersion:0};
  const db={
    user:{findFirst:async()=>({...user}),update:vi.fn(async({data})=>{
      Object.assign(user,{...data,accessVersion:user.accessVersion+1});
      return user;
    }),updateMany:vi.fn(async({data})=>{Object.assign(user,data);return {count:1}})},
    session:{deleteMany:vi.fn()},auditLog:{create:vi.fn()},
    $transaction:async(fn:(tx:unknown)=>unknown)=>fn(db),
  };
  return {db,user,service:createUsersService(db as never)};
}
describe('local suspension precedes provider synchronization',()=>{
  it('keeps a durable retry on provider outage and audits successful retry',async()=>{
    const {service,db,user}=setup('external');
    vi.mocked(setKeycloakRealmUserEnabled).mockRejectedValueOnce(new Error('offline'));
    await service.deactivateUser('t','old','admin');
    expect(db.session.deleteMany).toHaveBeenCalledWith({where:{userId:'old'}});
    expect(user).toMatchObject({isActive:false,identitySyncPending:true,accessVersion:1});
    expect(publishAccessState).toHaveBeenCalledWith({tenantId:'t',sub:'old',accessVersion:1},false,true);
    await expect(service.activateUser('t','old','admin')).rejects.toThrow('Retry');
    await service.deactivateUser('t','old','admin');
    expect(user.identitySyncPending).toBe(false);
    expect(db.auditLog.create).toHaveBeenCalledWith({data:expect.objectContaining({action:'IDENTITY_SYNCED',tenantId:'t'})});
  });
  it('does not call the identity provider for local seats',async()=>{
    vi.mocked(setKeycloakRealmUserEnabled).mockClear();
    const {service,user}=setup('local:t:synthetic');
    await service.deactivateUser('t','old','admin');
    expect(user).toMatchObject({isActive:false,identitySyncPending:false});
    await service.activateUser('t','old','admin');
    expect(publishAccessState).toHaveBeenCalledWith({tenantId:'t',sub:'old',accessVersion:2},true,true);
    expect(setKeycloakRealmUserEnabled).not.toHaveBeenCalled();
  });
});
