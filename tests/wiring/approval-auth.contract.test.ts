import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { registerInternalRoutes } from '../../services/auth-service/src/routes/internal.routes.js';
import { resolveManager, resolveRoleApprover } from '../../services/approval-service/src/services/approver-resolver.js';
import { createPoliciesService } from '../../services/approval-service/src/services/policies.service.js';
import { participantFilter } from '../../services/approval-service/src/services/requests.service.js';

afterEach(() => vi.unstubAllEnvs());

it('calls the real scoped Auth routes, excludes the applicant, inactive permissions and unrelated tenant grants', async () => {
  const app = createRequire(process.cwd() + '/services/auth-service/package.json')('fastify')();
  const candidate = (id: string, tenantId: string, permissions: string[]) => ({
    id, userRoles: [{role:{ name:'custom', tenantId, permissions }}],
  });
  const data = [
    candidate('other', 'another', ['*']),
    candidate('rep', 't', ['approvals:read']),
    candidate('self', 't', ['approvals:decide']),
    candidate('boss', 't', ['approvals:decide']),
  ];
  const findMany = vi.fn(async ({where}) => data.filter(u => !where.id || where.id === u.id));
  await registerInternalRoutes(app, {user: { findMany }, userProfile: {
    findFirst: async () => ({managerId:'boss'}),
  }} as never);
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test-approval-contract');
  try {
    vi.stubEnv('AUTH_SERVICE_URL', await app.listen({port:0,host:'127.0.0.1'}));
    expect(await resolveRoleApprover('t','SALES_MANAGER',['self'])).toBe('boss');
    expect(findMany.mock.calls[0]?.[0].where).toMatchObject({tenantId:'t',isActive:true,
      userRoles:{some:{role:{tenantId:'t',name:'SALES_MANAGER'}}}});
    expect(await resolveManager('t','rep')).toBe('boss');
    expect((await app.inject({method:'GET',url:'/api/v1/internal/users/by-role?role=SALES_MANAGER'})).statusCode).toBe(403);
  } finally { await app.close(); }
});

it('starts a quote manager policy once and never overrides existing tenant configuration', async () => {
  const createMany = vi.fn();
  const policy = createPoliciesService({approvalPolicy:{
    findFirst: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({id:'existing'}),
    createMany,
  }} as never);
  await policy.quotePolicy('t','quote');
  expect(createMany.mock.calls[0][0].data[0]).toMatchObject({tenantId:'t', module:'quote',
    steps:[{approverType:'ROLE',role:'SALES_MANAGER'}]});
  expect(await policy.quotePolicy('t','quote')).toBeNull();
  expect(await policy.quotePolicy('t','other')).toBeNull();
  expect(createMany).toHaveBeenCalledTimes(1);
});

it('restricts request lists and details to participants absent audit privileges', () => {
  expect(participantFilter('rep')).toMatchObject({OR:[{requestedBy:'rep'},{steps:{some:{OR:expect.any(Array)}}}]});
  expect(participantFilter()).toEqual({});
});
