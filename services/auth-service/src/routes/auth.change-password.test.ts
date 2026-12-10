import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

vi.hoisted(() => {
  process.env.JWT_SECRET ??= 'test-jwt-secret-0123456789abcdef0123456789';
});

vi.mock('../services/mfa.service.js', () => ({
  isMfaEnabled: vi.fn(async () => false),
}));

import { hashPassword } from '@nexus/security';
import { registerAuthRoutes } from './auth.js';
import { JwksKeyStore } from '../lib/jwt.js';

const OLD_PASSWORD = 'OldPass!12345';
const NEW_PASSWORD = 'NewPass!67890';

function createMockPrisma(passwordHash: string) {
  return {
    tenant: { findUnique: vi.fn(), findFirst: vi.fn() },
    user: {
      upsert: vi.fn(),
      findFirst: vi.fn(async () => ({
        id: 'usr_1',
        tenantId: 'tnt_1',
        email: 'rep@example.com',
        passwordHash,
      })),
      findUnique: vi.fn(async () => ({
        id: 'usr_1',
        tenantId: 'tnt_1',
        email: 'rep@example.com',
        userRoles: [{ role: { name: 'SALES_REP', permissions: ['deals:read'] } }],
      })),
      update: vi.fn(async () => ({ id: 'usr_1', tenantId: 'tnt_1' })),
    },
    role: { findFirst: vi.fn(async () => null) },
    userRole: { create: vi.fn() },
    session: {
      create: vi.fn(async ({ data }: any) => ({ id: 'ses_new', ...data })),
      findFirst: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    auditLog: { create: vi.fn(async () => ({})) },
    passwordReset: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    outboxMessage: { create: vi.fn() },
    $transaction: vi.fn(async (fn: any) => fn()),
    $disconnect: vi.fn(),
  };
}

async function createTestApp(prisma: ReturnType<typeof createMockPrisma>) {
  const app = Fastify();
  app.addHook('preHandler', async (request) => {
    (request as any).user = {
      tenantId: 'tnt_1',
      sub: 'usr_1',
      email: 'rep@example.com',
      roles: ['SALES_REP'],
      permissions: ['*'],
    };
    (request as any).requestContext = { set: () => undefined };
  });
  const keyStore = new JwksKeyStore();
  await keyStore.generateKeyPair();
  await registerAuthRoutes(app, prisma as any, keyStore, null as any, { log: async () => {} } as any);
  return app;
}

describe('POST /api/v1/auth/change-password', () => {
  let passwordHash: string;

  beforeEach(async () => {
    passwordHash = await hashPassword(OLD_PASSWORD);
  });

  it('revokes every existing session and hands the caller a fresh one', async () => {
    const prisma = createMockPrisma(passwordHash);
    const app = await createTestApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      payload: { currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD },
    });

    expect(res.statusCode).toBe(200);
    // The point of the change: a session that existed before the password change
    // must not survive it, including the caller's own.
    expect(prisma.session.deleteMany).toHaveBeenCalledWith({ where: { userId: 'usr_1' } });

    const body = res.json();
    expect(body.data.accessToken).toBeTruthy();
    expect(body.data.refreshToken).toBeTruthy();
    // The replacement session stores only the token hash.
    const created = prisma.session.create.mock.calls[0][0].data;
    expect(created.refreshTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(created)).not.toContain(body.data.refreshToken);
  });

  it('does not touch sessions when the current password is wrong', async () => {
    const prisma = createMockPrisma(passwordHash);
    const app = await createTestApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      payload: { currentPassword: 'WrongPass!0000', newPassword: NEW_PASSWORD },
    });

    expect(res.statusCode).toBe(401);
    expect(prisma.session.deleteMany).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('rejects a weak new password without revoking sessions', async () => {
    const prisma = createMockPrisma(passwordHash);
    const app = await createTestApp(prisma);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      payload: { currentPassword: OLD_PASSWORD, newPassword: 'short' },
    });

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(prisma.session.deleteMany).not.toHaveBeenCalled();
  });
});
