import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { createHash } from 'node:crypto';

vi.hoisted(() => {
  process.env.JWT_SECRET ??= 'test-jwt-secret-0123456789abcdef0123456789';
});

vi.mock('../services/session-auth.js', () => ({
  loginWithPassword: vi.fn(async () => ({ accessToken: 'access-token', refreshToken: 'refresh-token' })),
}));

import { registerInvitationsRoutes } from './invitations.routes.js';

const NOW = new Date('2026-12-10T09:00:00.000Z');
const TENANT = 'tnt_1';

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function invitationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inv_1',
    tenantId: TENANT,
    email: 'new.person@example.com',
    firstName: null,
    lastName: null,
    roleIds: ['role_rep'],
    tokenHash: hash('a'.repeat(43)),
    invitedBy: 'usr_admin',
    acceptedBy: null,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    acceptedAt: null,
    revokedAt: null,
    pendingEmail: 'new.person@example.com',
    lastSentAt: NOW,
    sendCount: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function createMockPrisma() {
  const prisma: any = {
    tenant: { findUnique: vi.fn(async () => ({ id: TENANT, name: 'Acme Gulf', slug: 'acme-gulf' })) },
    role: {
      findMany: vi.fn(async () => [{ id: 'role_rep' }]),
      findFirst: vi.fn(async () => ({ id: 'role_rep' })),
    },
    user: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async () => ({ id: 'usr_new', tenantId: TENANT, email: 'new.person@example.com' })),
    },
    invitation: {
      count: vi.fn(async () => 1),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      create: vi.fn(async ({ data }: any) => invitationRow({ ...data, id: 'inv_1' })),
      update: vi.fn(async ({ data }: any) => invitationRow({ ...data })),
    },
    auditLog: { create: vi.fn(async () => ({})) },
    outboxMessage: { create: vi.fn(async () => ({})) },
    // The acceptance path binds transaction-local settings before it reads, so
    // the transaction client must accept and record that call.
    $executeRawUnsafe: vi.fn(async () => 1),
    $transaction: vi.fn(async (fn: any) => fn(prisma)),
  };
  return prisma;
}

async function createTestApp(
  prisma: ReturnType<typeof createMockPrisma>,
  permissions: string[] = ['*']
) {
  const app = Fastify();
  app.setErrorHandler((error: any, _request, reply) => {
    reply.code(error.statusCode ?? 500).send({
      success: false,
      error: { code: error.code ?? 'INTERNAL', message: error.message },
    });
  });
  app.addHook('preHandler', async (request) => {
    (request as any).user = {
      tenantId: TENANT,
      sub: 'usr_admin',
      email: 'admin@example.com',
      roles: ['ADMIN'],
      permissions,
    };
    (request as any).requestContext = { set: () => undefined };
  });
  await registerInvitationsRoutes(app, prisma as any, {} as any);
  return app;
}

describe('invitation routes', () => {
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    // Keep pending and expired invitation fixtures on the same timeline.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    prisma = createMockPrisma();
  });

  afterEach(() => { vi.useRealTimers(); });

  it('POST /api/v1/invitations returns 201 with the invitation and never the token', async () => {
    const app = await createTestApp(prisma);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: { email: 'new.person@example.com' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.data.resent).toBe(false);
    expect(body.data.invitation.status).toBe('PENDING');
    // The token is the whole of the authentication at accept time: whoever holds
    // it becomes the account, with the invited address. The inviter must not be
    // able to read it back, or they can accept on the invitee's behalf.
    expect(body.data.token).toBeUndefined();
    expect(body.data.invitationUrl).toBeUndefined();
  });

  it('POST /api/v1/invitations/:id/dev-token is a 404 when the environment does not expose it', async () => {
    delete process.env.NEXUS_EXPOSE_INVITATION_TOKEN;
    // A real, PENDING invitation is waiting behind the route, so a route that
    // forgot to check the flag would answer 200 here rather than 404 for the
    // wrong reason (a missing row).
    prisma.invitation.findFirst.mockResolvedValue(invitationRow());
    const app = await createTestApp(prisma);
    const res = await app.inject({ method: 'POST', url: '/api/v1/invitations/inv_1/dev-token' });
    expect(res.statusCode).toBe(404);
    expect(res.json().data).toBeUndefined();
    expect(prisma.invitation.update).not.toHaveBeenCalled();
  });

  it('POST /api/v1/invitations/:id/dev-token refuses in production even with the flag set', async () => {
    const previous = process.env.NODE_ENV;
    process.env.NEXUS_EXPOSE_INVITATION_TOKEN = 'true';
    (process.env as Record<string, string>).NODE_ENV = 'production';
    try {
      prisma.invitation.findFirst.mockResolvedValue(invitationRow());
      const app = await createTestApp(prisma);
      const res = await app.inject({ method: 'POST', url: '/api/v1/invitations/inv_1/dev-token' });
      expect(res.statusCode).toBe(404);
      expect(prisma.invitation.update).not.toHaveBeenCalled();
    } finally {
      (process.env as Record<string, string>).NODE_ENV = previous as string;
      delete process.env.NEXUS_EXPOSE_INVITATION_TOKEN;
    }
  });

  it('POST /api/v1/invitations/:id/dev-token rotates the token where the environment allows it', async () => {
    process.env.NEXUS_EXPOSE_INVITATION_TOKEN = 'true';
    try {
      prisma.invitation.findFirst.mockResolvedValue(invitationRow());
      const app = await createTestApp(prisma);
      const res = await app.inject({ method: 'POST', url: '/api/v1/invitations/inv_1/dev-token' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(typeof body.data.token).toBe('string');
      expect(body.data.token.length).toBeGreaterThan(20);
      // Rotating must write the new hash: the old emailed link stops working.
      expect(prisma.invitation.update).toHaveBeenCalled();
      const updateArg = prisma.invitation.update.mock.calls[0][0];
      expect(updateArg.data.tokenHash).not.toBe(hash('a'.repeat(43)));
      // The audit row must name the actor and the invitation, not just the fact.
      const audit = prisma.auditLog.create.mock.calls[0][0].data;
      expect(audit.action).toBe('INVITATION_TOKEN_ROTATED');
      expect(audit.userId).toBe('usr_admin');
      expect(audit.resourceId).toBe('inv_1');
      expect(audit.newValue.invitationId).toBe('inv_1');
      expect(audit.newValue.rotatedBy).toBe('usr_admin');
      expect(audit.newValue.invitedEmail).toBe('new.person@example.com');
    } finally {
      delete process.env.NEXUS_EXPOSE_INVITATION_TOKEN;
    }
  });

  it('POST /api/v1/invitations rejects a malformed body', async () => {
    const app = await createTestApp(prisma);
    const res = await app.inject({ method: 'POST', url: '/api/v1/invitations', payload: { email: 'nope' } });
    expect([400, 422]).toContain(res.statusCode);
    expect(prisma.invitation.create).not.toHaveBeenCalled();
  });

  it('POST /api/v1/invitations is refused without the invite permission', async () => {
    const app = await createTestApp(prisma, ['contacts:read']);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: { email: 'new.person@example.com' },
    });
    expect(res.statusCode).toBe(403);
    expect(prisma.invitation.create).not.toHaveBeenCalled();
  });

  it('GET /api/v1/invitations lists invitations for the tenant', async () => {
    prisma.invitation.findMany.mockResolvedValue([invitationRow()]);
    const app = await createTestApp(prisma);
    const res = await app.inject({ method: 'GET', url: '/api/v1/invitations' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.total).toBe(1);
    expect(body.data.invitations[0]).toMatchObject({ id: 'inv_1', status: 'PENDING' });
    // Tenant scoping is passed explicitly to the query, not implied.
    expect(prisma.invitation.findMany.mock.calls[0][0].where).toMatchObject({ tenantId: TENANT });
  });

  it('DELETE /api/v1/invitations/:id revokes', async () => {
    prisma.invitation.findFirst.mockResolvedValue(invitationRow());
    prisma.invitation.update.mockResolvedValue(invitationRow({ revokedAt: NOW, pendingEmail: null }));
    const app = await createTestApp(prisma);
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/invitations/inv_1' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('REVOKED');
  });

  it('GET /api/v1/auth/invite/:token previews an invitation', async () => {
    prisma.invitation.findUnique.mockResolvedValue({
      ...invitationRow({ tokenHash: hash('d'.repeat(43)) }),
      tenant: { name: 'Acme Gulf', slug: 'acme-gulf' },
    });
    const app = await createTestApp(prisma);
    const res = await app.inject({ method: 'GET', url: `/api/v1/auth/invite/${'d'.repeat(43)}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ organisationName: 'Acme Gulf', status: 'PENDING' });
  });

  it('POST /api/v1/auth/invite/accept creates the member and returns tokens', async () => {
    const token = 'e'.repeat(43);
    prisma.invitation.findUnique.mockResolvedValue({
      ...invitationRow({ tokenHash: hash(token) }),
      tenant: { id: TENANT, slug: 'acme-gulf', name: 'Acme Gulf' },
    });
    const app = await createTestApp(prisma, []);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/invite/accept',
      payload: { token, password: 'Str0ng!Passw0rd9', firstName: 'Nour', lastName: 'Hassan' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toEqual({ accessToken: 'access-token', refreshToken: 'refresh-token' });
    expect(prisma.user.create).toHaveBeenCalledTimes(1);
  });

  it('POST /api/v1/auth/invite/accept rejects an expired link', async () => {
    const token = 'f'.repeat(43);
    prisma.invitation.findUnique.mockResolvedValue({
      ...invitationRow({ tokenHash: hash(token), expiresAt: new Date('2026-12-01T00:00:00.000Z') }),
      tenant: { id: TENANT, slug: 'acme-gulf', name: 'Acme Gulf' },
    });
    const app = await createTestApp(prisma, []);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/invite/accept',
      payload: { token, password: 'Str0ng!Passw0rd9', firstName: 'Nour', lastName: 'Hassan' },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });
});
