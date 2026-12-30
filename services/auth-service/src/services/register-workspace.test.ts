import { signupMetrics } from './usage.service.js';
/**
 * Signup provisioning: does registerWorkspace actually ask crm-service to fill
 * the new workspace, and does it do it only after the tenant and its admin exist?
 *
 * The provisioning client swallows its own failures (proved in
 * lib/workspace-provisioning.test.ts), so what matters here is the wiring: the
 * right tenant id, the right owner, and the order.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_SECRET ??= 'test-jwt-secret-0123456789abcdef0123456789';
});

vi.mock('./mfa.service.js', () => ({ isMfaEnabled: vi.fn(async () => false) }));
vi.mock('../lib/keycloak.js', () => ({ verifyKeycloakAccessToken: vi.fn() }));
vi.mock('../lib/email-scope.js', () => ({
  withAuthEmail: (_p: unknown, _e: unknown, fn: (tx: unknown) => unknown) => fn(_p),
  withAuthUserId: (_p: unknown, _u: unknown, fn: (tx: unknown) => unknown) => fn(_p),
  withBoundSettings: (_p: unknown, _s: unknown, fn: (tx: unknown) => unknown) => fn(_p),
  withSessionToken: (_p: unknown, _t: unknown, fn: (tx: unknown) => unknown) => fn(_p),
  withWorkspaceSlug: (_p: unknown, _s: unknown, fn: (tx: unknown) => unknown) => fn(_p),
}));
vi.mock('../lib/workspace-provisioning.js', () => ({
  provisionWorkspaceRecords: vi.fn(async () => ({ ok: true, status: 201 })),
}));

import { provisionWorkspaceRecords } from '../lib/workspace-provisioning.js';
import { loginWithPassword, registerWorkspace } from './session-auth.js';

function createPrisma() {
  let tenant: any;
  let owner: any;
  const prisma: any = {
    company:{create:vi.fn(async()=>({}))},
    tenantEntitlement: { create: vi.fn(async () => ({})) },
    tenant: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: any) => (tenant = {...data, isActive:true})),
      updateMany: vi.fn(async ({ where, data }: any) => {
        if (where.id !== tenant.id || JSON.stringify(tenant.settings)!==JSON.stringify(where.settings.equals)) return { count:0 };
        tenant = {...tenant,...data};
        return { count:1 };
      }),
    },
    role: {
      createMany: vi.fn(async () => ({ count: 3 })),
      findFirst: vi.fn(async () => ({ id: 'role_super' })),
    },
    user: {
      update: vi.fn(),
      create: vi.fn(async ({ data }: any) => (owner = {
        passwordHash:data.passwordHash,
        id: 'usr_new_admin',
        tenantId: data.tenantId,
        email: data.email,
        mustChangePassword: false,
      })),
      findUnique: vi.fn(async () => ({
        id: 'usr_new_admin',
        tenant, tenantId:tenant.id,
        email: 'owner@example.com',
        isActive: true,
        userRoles: [{ role: { name: 'SUPER_ADMIN', permissions: ['*'] } }],
      })),
      findFirst: vi.fn(async () => owner),
    },
    auditLog: { create:vi.fn() },
    userRole: { create: vi.fn(async () => ({})) },
    session: { create: vi.fn(async () => ({ id: 'sess_1' })) },
    $executeRawUnsafe: vi.fn(async () => 1),
  };
  return prisma;
}

const keyStore = { sign: vi.fn(async () => 'signed-token') } as any;
const request = {
  headers: {},
  ip: '127.0.0.1',
  requestContext: { set: vi.fn() },
} as any;

const INPUT = {
  companyName: 'Acme Gulf',
  email: 'owner@example.com',
  password: 'Str0ng!Passw0rd9',
  firstName: 'Nour',
  lastName: 'Hassan',
};

describe('registerWorkspace provisioning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('seeds an isolated business line with matching company and owner clock',async()=>{
    const prisma=createPrisma();
    const org={kind:'business_line' as const,timezone:'Africa/Cairo',country:'Egypt',legalName:'Example Holdings',industry:'Manufacturing'};
    await registerWorkspace(keyStore,prisma,request,{...INPUT,organization:org},{});
    const tenant=prisma.tenant.create.mock.calls[0][0].data;
    expect(tenant.settings).toMatchObject({workspaceKind:org.kind,workspace:{businessTimezone:org.timezone}});
    expect(prisma.company.create.mock.calls[0][0].data).toMatchObject({tenantId:tenant.id,name:INPUT.companyName,legalName:org.legalName,timezone:org.timezone});
    expect(prisma.user.create.mock.calls[0][0].data).toMatchObject({tenantId:tenant.id,timezone:org.timezone});
  });

  it('provisions the configured six-metric plan in the signup transaction', async () => {
    const prisma = createPrisma();
    expect(signupMetrics).toHaveLength(6);
    const limits = Object.fromEntries(signupMetrics.map(metric => [metric, { mode: 'hard', limit: 20 }]));
    const template = { plan: 'Test', enabled: true, limits };
    try {
      vi.stubEnv('NEXUS_SIGNUP_PLAN_JSON', JSON.stringify(template));
      await registerWorkspace(keyStore, prisma, request, INPUT, {});
      expect(prisma.tenantEntitlement.create).toHaveBeenCalledWith({ data: {
        ...template, tenantId: prisma.tenant.create.mock.calls[0][0].data.id,
      } });
      vi.stubEnv('NEXUS_SIGNUP_PLAN_JSON', JSON.stringify({ ...template, limits: {} }));
      await expect(registerWorkspace(keyStore, prisma, request, INPUT, {})).rejects.toThrow('all usage metrics');
      expect(prisma.tenant.create).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it('asks crm-service to fill the workspace it just created', async () => {
    const prisma = createPrisma();
    await registerWorkspace(keyStore, prisma, request, INPUT, {});

    expect(provisionWorkspaceRecords).toHaveBeenCalledTimes(1);
    const arg = (provisionWorkspaceRecords as any).mock.calls[0][0];
    expect(arg.tenantId).toBe(prisma.tenant.create.mock.calls[0][0].data.id);
    expect(arg.ownerId).toBe('usr_new_admin');
  });

  it('provisions only after the tenant and its first admin exist', async () => {
    const prisma = createPrisma();
    await registerWorkspace(keyStore, prisma, request, INPUT, {});

    const order = (fn: any) => fn.mock.invocationCallOrder[0];
    expect(order(provisionWorkspaceRecords)).toBeGreaterThan(order(prisma.tenant.create));
    expect(order(provisionWorkspaceRecords)).toBeGreaterThan(order(prisma.user.create));
  });

  it('keeps setup pending without a session and resumes on owner login without creating another tenant', async () => {
    vi.mocked(provisionWorkspaceRecords).mockResolvedValueOnce({ ok:false, error:'CRM down' });
    const prisma = createPrisma();
    await expect(registerWorkspace(keyStore, prisma, request, INPUT, {})).rejects.toMatchObject({
      code:'WORKSPACE_PENDING', statusCode:503,
    });
    expect(prisma.session.create).not.toHaveBeenCalled();
    expect(keyStore.sign).not.toHaveBeenCalled();
    const login = () => loginWithPassword(keyStore, prisma, request, INPUT.email, INPUT.password, {});
    await expect(login()).resolves.toMatchObject({accessToken:'signed-token'});
    await expect(login()).resolves.toMatchObject({accessToken:'signed-token'});
    expect(prisma.tenant.create).toHaveBeenCalledTimes(1);
    expect(prisma.user.create).toHaveBeenCalledTimes(1);
    expect(provisionWorkspaceRecords).toHaveBeenCalledTimes(2);
    const calls = vi.mocked(provisionWorkspaceRecords).mock.calls;
    expect(calls[1]).toEqual(calls[0]);
  });

  it('does not seed or sign in if another caller claimed the workspace', async () => {
    const prisma = createPrisma();
    prisma.tenant.updateMany.mockResolvedValueOnce({count:0});
    await expect(registerWorkspace(keyStore, prisma, request, INPUT, {})).rejects.toMatchObject({code:'WORKSPACE_PENDING'});
    expect(provisionWorkspaceRecords).not.toHaveBeenCalled();
    expect(prisma.session.create).not.toHaveBeenCalled();
  });

  it('does not issue tokens if a concurrent settings change prevents completion', async () => {
    const prisma = createPrisma();
    vi.mocked(provisionWorkspaceRecords).mockImplementationOnce(async () => {
      prisma.tenant.updateMany.mockResolvedValueOnce({count:0});
      return {ok:true,status:201};
    });
    await expect(registerWorkspace(keyStore, prisma, request, INPUT, {})).rejects.toMatchObject({code:'WORKSPACE_PENDING'});
    expect(prisma.session.create).not.toHaveBeenCalled();
  });
});
