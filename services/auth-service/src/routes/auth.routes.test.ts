import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';

// mfa.service.ts (imported transitively via ./auth.js → session-auth) throws at
// module load when neither MFA_ENCRYPTION_KEY nor a >=32-char JWT_SECRET is
// set. vi.hoisted runs before the static imports below, so the env is in place
// before that module-level check executes.
vi.hoisted(() => {
  process.env.JWT_SECRET ??= 'test-jwt-secret-0123456789abcdef0123456789';
});

import { registerAuthRoutes } from './auth.js';
import { JwksKeyStore } from '../lib/jwt.js';

const pinStatement = vi.fn(async () => undefined);

function createMockPrisma() {
  const mock: Record<string, any> = {
    tenant: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    user: {
      upsert: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(),
    },
    session: {
      create: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(),
    },
    role: {
      findFirst: vi.fn(),
    },
    userRole: {
      create: vi.fn(),
    },
    passwordReset: {
      create: vi.fn(async () => ({id:'reset-1'})),
    },
    outboxMessage: {
      create: vi.fn(),
    },
    $disconnect: vi.fn(),
  };

  // Prisma passes a transaction client to the callback, and the email-scope
  // helper binds `app.auth_email` with a raw statement on that client. Calling
  // fn() with no client made every pinned lookup throw, which is what turned
  // forgot-password into a 500. The transaction client carries the same
  // delegates as the client itself, so a lookup made inside the transaction is
  // the one the test primes.
  mock.$transaction = vi.fn(async (fn: unknown) =>
    typeof fn === 'function'
      ? (fn as (tx: unknown) => Promise<unknown>)({ ...mock, $executeRawUnsafe: pinStatement })
      : fn
  );

  return mock;
}

function createTestApp(prisma: ReturnType<typeof createMockPrisma>, keyStore: JwksKeyStore) {
  const app = Fastify();
  registerAuthRoutes(app, prisma as any, keyStore, null as any, { log: async () => {} } as any);
  return app;
}

describe('auth routes', () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let keyStore: JwksKeyStore;

  beforeEach(() => {
    prisma = createMockPrisma();
    keyStore = new JwksKeyStore();
    // pinStatement is shared across cases, so its recorded calls have to be
    // cleared or an assertion about "the first raw statement" reads the
    // previous test's.
    pinStatement.mockClear();
  });

  it('POST /api/v1/auth/login missing body returns 400', async () => {
    const app = createTestApp(prisma, keyStore);
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: {} });
    expect([400, 422]).toContain(res.statusCode);
  });

  it('POST /api/v1/auth/refresh missing body returns 400', async () => {
    const app = createTestApp(prisma, keyStore);
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: {} });
    expect([400, 422]).toContain(res.statusCode);
  });

  it('POST /api/v1/auth/forgot-password returns message', async () => {
    const app = createTestApp(prisma, keyStore);
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/forgot-password', payload: { email: 'test@example.com' } });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.success).toBe(true);
    expect(body.data.message).toContain('password reset');
  });

  it('binds transactional password reset delivery to the matched user workspace', async () => {
    const app = createTestApp(prisma, keyStore);
    const email = 'test@example.com';
    prisma.user.findMany.mockResolvedValue([{ id: 'user', tenantId: 'matched', email }]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    try {
      const res = await app.inject({ method: 'POST', url: '/api/v1/auth/forgot-password',
        headers: { 'x-tenant-id': 'other' }, payload: { email } });
      expect(res.statusCode).toBe(200);
      expect(prisma.outboxMessage.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ tenantId: 'matched', payload: expect.objectContaining({ tenantId: 'matched' }) }),
      });
    } finally { vi.unstubAllGlobals(); await app.close(); }
  });

  it('binds the email before the reset lookup that depends on it', async () => {
    const app = createTestApp(prisma, keyStore);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: 'test@example.com' },
    });
    expect(res.statusCode).toBe(200);

    // User is tenant-scoped and a reset request arrives with no tenant, so the
    // bound email is what lets the policy admit the row. It has to be bound
    // before the read that depends on it, not after.
    expect(pinStatement).toHaveBeenCalledWith(
      'SELECT set_config($1, $2, true)',
      'app.auth_email',
      'test@example.com'
    );
    expect(pinStatement.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.user.findMany.mock.invocationCallOrder[0]
    );
  });
});
