import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { registerUsersRoutes } from './users.routes.js';
import { userFactory } from '../test/factories/user.factory.js';

function createMockPrisma() {
  return {
    user: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    userRole: {
      deleteMany: vi.fn(),
      createMany: vi.fn(),
    },
    role: {
      findMany: vi.fn(),
    },
    auditLog: {
      create: vi.fn(),
    },
    $transaction: vi.fn(async (fn: unknown) => (typeof fn === 'function' ? fn() : fn)),
    $queryRaw: vi.fn(async () => []),
    $executeRawUnsafe: vi.fn(async () => ({})),
    $disconnect: vi.fn(),
  };
}

async function createTestApp(prisma: ReturnType<typeof createMockPrisma>, permissions: string[] = ['*']) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    (request as any).user = { tenantId: 'ten_test', sub: 'usr_test', email: 'test@example.com', roles: ['ADMIN'], permissions };
  });
  // Must be awaited: registerUsersRoutes awaits app.register() internally and
  // registers another route after that await. Left un-awaited it races avvio's
  // boot from app.inject() and the instance never becomes ready (inject hangs).
  await registerUsersRoutes(app, prisma as any, { log: async () => {} } as any);
  return app;
}

describe('users routes', () => {
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    prisma = createMockPrisma();
  });

  it('limits meeting expansion to verified staff in the selected local group without user administration', async () => {
    const app = await createTestApp(prisma, ['activities:create']);
    prisma.role.findMany.mockResolvedValue([{ id:'sales', name:'Sales' }]);
    prisma.user.findMany.mockResolvedValue([{ email: 'Rep@example.test' }, { email: 'rep@example.test' }]);
    const groups = await app.inject('/api/v1/me/meeting-groups');
    expect(groups.json().data).toEqual([{ id:'sales', name:'Sales' }]);
    const result = await app.inject({method:'POST',url:'/api/v1/me/meeting-recipients',payload:{kind:'group',id:'sales'}});
    expect(result.json().data).toEqual(['rep@example.test']);
    expect(prisma.user.findMany).toHaveBeenCalledWith({
      where:{tenantId:'ten_test',isActive:true,emailVerified:true,identitySyncPending:false,
        userRoles:{some:{roleId:'sales',role:{tenantId:'ten_test'}}}},select:{email:true},take:501,
    });
    expect(result.headers['cache-control']).toContain('no-store');
    prisma.user.findMany.mockResolvedValue([]);
    expect((await app.inject({method:'POST',url:'/api/v1/me/meeting-recipients',payload:{kind:'person',id:'foreign'}})).statusCode).toBe(422);
    prisma.user.findMany.mockResolvedValue(Array(501).fill({email:'example@example.org'}));
    expect((await app.inject({method:'POST',url:'/api/v1/me/meeting-recipients',payload:{kind:'group',id:'all'}})).statusCode).toBe(422);
    await app.close();
  });

  it('does not expose meeting directory choices to a read-only identity', async () => {
    const app = await createTestApp(prisma, ['activities:read']);
    expect((await app.inject('/api/v1/me/directory?forMeeting=true')).statusCode).toBe(403);
    expect((await app.inject('/api/v1/me/meeting-groups')).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url:'/api/v1/me/meeting-recipients',payload:{kind:'person',id:'rep'}})).statusCode).toBe(403);
    expect(prisma.user.findMany).not.toHaveBeenCalled();
    await app.close();
  });

  it('limits the delegation picker to eligible local approvers without exposing grants', async () => {
    const app = await createTestApp(prisma);
    prisma.user.findMany.mockResolvedValue(['approver','reader','foreign'].map(id => ({
      id, firstName: id, lastName: 'Tester', isActive: true,
      userRoles: [{ role: { name: 'Custom', tenantId: id === 'foreign' ? 'other' : 'ten_test',
        permissions: [id === 'reader' ? 'approvals:read' : 'approvals:decide'] } }],
    })));
    const response = await app.inject('/api/v1/me/directory?forApproval=true');
    expect(response.statusCode).toBe(200);
    expect(response.json().data.data).toEqual([{ id: 'approver', firstName: 'approver', lastName: 'Tester', isActive: true }]);
    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: 'ten_test', isActive: true },
    }));
    await app.close();
  });

  it('only includes active local contact readers with update access in routing', async () => {
    const app = await createTestApp(prisma, ['contacts:update']);
    prisma.user.findMany.mockResolvedValue(['seller','reader','foreign'].map(id => ({
      id, firstName: id, lastName: 'Tester', isActive: true,
      userRoles: [{ role: { name: 'Custom', tenantId: id === 'foreign' ? 'other' : 'ten_test',
        permissions: id === 'reader' ? ['contacts:read'] : ['contacts:read','contacts:update'] } }],
    })));
    const response = await app.inject('/api/v1/me/directory?forContact=true&userId=seller');
    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ tenantId: 'ten_test', isActive: true, id: 'seller' }),
    }));
    expect(response.statusCode).toBe(200);
    expect(response.json().data.data).toEqual([{ id: 'seller', firstName: 'seller', lastName: 'Tester', isActive: true }]);
    await app.close();
  });

  it('only includes active local lead readers with update access in routing', async () => {
    const app = await createTestApp(prisma);
    prisma.user.findMany.mockResolvedValue(['seller','reader','foreign'].map(id => ({
      id, firstName: id, lastName: 'Tester', isActive: true,
      userRoles: [{ role: { name: 'Custom', tenantId: id === 'foreign' ? 'other' : 'ten_test',
        permissions: id === 'reader' ? ['leads:read'] : ['leads:read','leads:update'] } }],
    })));
    const response = await app.inject('/api/v1/me/directory?forLead=true');
    expect(response.statusCode).toBe(200);
    expect(response.json().data.data).toEqual([{ id: 'seller', firstName: 'seller', lastName: 'Tester', isActive: true }]);
    await app.close();
  });

  it('paginates eligible active agents in the caller workspace without exposing grants or contact information', async () => {
    const app = await createTestApp(prisma, ['tickets:assign']);
    prisma.role.findMany.mockResolvedValue([
      { id: 'read', name: 'Custom', permissions: ['tickets:read'] },
      { id: 'write', name: 'Custom', permissions: ['tickets:update'] },
      { id: 'agent', name: 'CUSTOMER_SUCCESS', permissions: [] },
    ]);
    prisma.user.count.mockResolvedValue(501);
    prisma.user.findMany.mockResolvedValue([
      { id: 'local', firstName: 'Alex', lastName: 'Lee', isActive: true,
        email: 'hidden@example.test', profile: { tenantId: 'ten_test', department: 'West', jobTitle: 'Agent' } },
      { id: 'peer', firstName: 'Alex', lastName: 'Lee', isActive: true,
        profile: { tenantId: 'other', department: 'Hidden' } },
    ]);
    const response = await app.inject('/api/v1/me/directory?forTicket=true&page=5&limit=100');
    expect(response.statusCode).toBe(200);
    expect(prisma.role.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: 'ten_test' } }));
    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      skip: 400, take: 100, where: {
        tenantId: 'ten_test', isActive: true,
        AND: [['read', 'agent'], ['write', 'agent']].map(ids => ({ userRoles: { some: { roleId: { in: ids } } } })),
      },
    }));
    expect(response.json().data.totalPages).toBe(6);
    expect(response.json().data.data.map((row: { directoryLabel: string }) => row.directoryLabel)).toEqual(['West / Agent', '']);
    expect(response.payload).not.toMatch(/email|permissions|Hidden|tenantId|userRoles/);
    await app.close();
  });

  it('requires ticket assignment permission before listing resolvers', async () => {
    const app = await createTestApp(prisma, ['tickets:read']);
    const response = await app.inject('/api/v1/me/directory?forTicket=true');
    expect(response.statusCode).toBe(403);
    expect(prisma.user.findMany).not.toHaveBeenCalled();
    await app.close();
  });

  it('GET /api/v1/users returns paginated list', async () => {
    const app = await createTestApp(prisma);
    prisma.user.count.mockResolvedValue(0);
    prisma.user.findMany.mockResolvedValue([]);

    const res = await app.inject({ method: 'GET', url: '/api/v1/users' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
    expect(body.data.data).toEqual([]);
  });

  it('GET /api/v1/users/:id returns user', async () => {
    const app = await createTestApp(prisma);
    // IdParamSchema requires a cuid — an id like 'usr_123' fails validation.
    const user = userFactory({ id: 'clw0000000000000000000000' });
    prisma.user.findFirst.mockResolvedValue(user);

    const res = await app.inject({ method: 'GET', url: `/api/v1/users/${user.id}` });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
    expect(body.data.id).toBe(user.id);
  });

  it('GET /api/v1/users/:slug/availability returns slots for the projection only', async () => {
    const app = await createTestApp(prisma);
    const user = userFactory({ isActive: true, email: 'test@example.com' });
    // The route reads through public_rep_by_slug, whose projection is the
    // contract: id, tenantId, firstName, timezone. It never selects the row, so
    // the address and the surname cannot come back to an unauthenticated caller.
    prisma.$queryRaw.mockResolvedValueOnce([
      { id: user.id, tenantId: user.tenantId, firstName: user.firstName, timezone: 'UTC' },
    ] as never);

    const res = await app.inject({ method: 'GET', url: '/api/v1/users/test/availability' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
    expect(Array.isArray(body.data.slots)).toBe(true);
    expect(body.data.rep).toEqual({
      id: user.id,
      tenantId: user.tenantId,
      firstName: user.firstName,
      timezone: 'UTC',
    });
    expect(JSON.stringify(body)).not.toContain('test@example.com');
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });
});

describe('searching encrypted directory names', () => {
  it.each(['/me/directory','/users'])('matches a full name before paging on %s', async route => {
    const db = createMockPrisma();
    const app = await createTestApp(db);
    const row = {id:'one',firstName:'Nora',lastName:'Haddad',isActive:true};
    db.user.findMany.mockResolvedValueOnce([
      row, {...row,id:'two'}, {...row,id:'unrelated',lastName:'Saleh'},
    ]).mockResolvedValueOnce([{...row,id:'two'}]);
    db.user.count.mockResolvedValue(2);
    try {
      const response = await app.inject('/api/v1' + route + '?search=nOrA%20HaDd&page=2&limit=1');
      expect(response.statusCode).toBe(200);
      expect(db.user.findMany.mock.calls[0][0]).toMatchObject({
        where:{tenantId:'ten_test',isActive:true},select:{id:true,firstName:true,lastName:true},
      });
      if(route === '/me/directory')expect(db.user.findMany.mock.calls[0][0].select.email).toBeUndefined();
      expect(db.user.findMany.mock.calls[1][0]).toMatchObject({
        where:{tenantId:'ten_test',isActive:true,id:{in:['one','two']}},skip:1,take:1,
      });
      expect(response.json().data.total).toBe(2);
    } finally {await app.close()}
  });
});
