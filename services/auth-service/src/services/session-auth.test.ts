import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_SECRET ??= 'test-jwt-secret-0123456789abcdef0123456789';
});

vi.mock('../lib/keycloak.js', () => ({
  verifyKeycloakAccessToken: vi.fn(),
}));
vi.mock('./mfa.service.js', () => ({
  isMfaEnabled: vi.fn(async () => false),
}));

import { verifyKeycloakAccessToken } from '../lib/keycloak.js';
import { JwksKeyStore } from '../lib/jwt.js';
import {
  createSession,
  endBrowserSession,
  issueSession,
  hashRefreshToken,
  listWorkspacesForEmail,
  loginWithKeycloak, loginWithPassword,
  refreshTokens,
  revokeSession,
} from './session-auth.js';

const USER = { id: 'usr_1', tenantId: 'tnt_1', email: 'rep@example.com', isActive: true };
const TENANT = { id: 'tnt_1', slug: 'acme-gulf', isActive: true };

function createMockPrisma() {
  const prisma: any = {
    tenant: { findUnique: vi.fn(async () => TENANT), findFirst: vi.fn(async () => TENANT) },
    user: {
      upsert: vi.fn(async () => ({ ...USER })),
      findUnique: vi.fn(async () => ({
        ...USER,
        userRoles: [{ role: { name: 'SALES_REP', permissions: ['deals:read'] } }],
      })),
      findFirst: vi.fn(async () => ({ ...USER })),
      update: vi.fn(async () => ({ ...USER })),
    },
    role: { findFirst: vi.fn(async () => null) },
    userRole: { create: vi.fn(async () => ({})) },
    auditLog:{ create: vi.fn(async () => ({})) },
    session: {
      create: vi.fn(async ({ data }: any) => ({ id: 'ses_new', ...data })),
      findFirst: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
      delete: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
  };
  // The lookup bindings open a transaction and issue one set_config in it. The
  // mock runs the callback against itself, so the model calls the code makes are
  // still observable - which is the point of these tests - and it records the
  // settings so a test can assert what was bound.
  prisma.$transaction = vi.fn(async (fn: any) => fn(prisma));
  prisma.$executeRawUnsafe = vi.fn(async () => ({}));
  prisma.$queryRaw = vi.fn(async () => []);
  return prisma;
}

/** The session row as the rotation reads it now: by hash, columns only. */
function sessionOnly(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ses_1',
    userId: USER.id,
    familyId: 'fam_1',
    replacedBy: null,
    expiresAt: new Date(Date.now() + 60_000),
    mfaVerified: false,
    ...overrides,
  };
}

/** The account behind it, read by the id the session named. */
function accountRow(overrides: Record<string, unknown> = {}) {
  return {
    ...USER,
    tenant: TENANT,
    userRoles: [{ role: { name: 'SALES_REP', permissions: ['deals:read'] } }],
    ...overrides,
  };
}

it('does not manufacture a role for users with no assignments and signs the actual name', async () => {
  const db = createMockPrisma();
  db.user.findUnique.mockResolvedValueOnce(accountRow({userRoles:[],firstName:'Nora',lastName:'Haddad'}));
  const sign = vi.fn(async () => 'signed');
  await issueSession({sign} as unknown as JwksKeyStore, db, USER, {});
  expect(sign).toHaveBeenCalledWith(expect.objectContaining({
    roles:[],permissions:[],name:'Nora Haddad',
  }),expect.anything());
  expect(db.userRole.create).not.toHaveBeenCalled();
});

it('sign-out consumes the refresh family and invalidates the previous access version', async () => {
  const db = createMockPrisma();
  db.session.findFirst.mockResolvedValueOnce(sessionOnly({replacedBy: 'newer'}));
  db.user.update.mockResolvedValueOnce({...USER, accessVersion: 3});
  await endBrowserSession(db, 'browser-refresh');
  expect(db.session.findFirst.mock.calls[0][0].where).toEqual({refreshTokenHash: hashRefreshToken('browser-refresh')});
  expect(db.session.deleteMany).toHaveBeenCalledWith({where:{userId: USER.id, user:{tenantId:USER.tenantId}, OR:[{familyId:'fam_1'},{id:'fam_1'}]}});
  expect(db.user.update).toHaveBeenCalledWith(expect.objectContaining({
    where:{tenantId:USER.tenantId, id:USER.id},data:{accessVersion:{increment:1}},
  }));
  await endBrowserSession(db, 'missing-refresh');
  expect(db.user.update).toHaveBeenCalledTimes(1);
});

describe('hashRefreshToken', () => {
  it('is a stable sha-256 hex digest, so the raw token is never stored', () => {
    const hash = hashRefreshToken('token-value');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(hashRefreshToken('token-value'));
    expect(hash).not.toContain('token-value');
  });
});

describe('createSession', () => {
  it('stores only the hash and returns the raw token once', async () => {
    const prisma = createMockPrisma();
    const issued = await createSession(prisma, USER, { userAgent: 'vitest', ip: '127.0.0.1' });

    const stored = prisma.session.create.mock.calls[0][0].data;
    expect(stored.refreshTokenHash).toBe(hashRefreshToken(issued.refreshToken));
    expect(JSON.stringify(stored)).not.toContain(issued.refreshToken);
    expect(stored.familyId).toBe(issued.familyId);
    expect(stored.userAgent).toBe('vitest');
  });

  it('joins the family it is given when rotating', async () => {
    const prisma = createMockPrisma();
    const issued = await createSession(prisma, USER, {}, { familyId: 'fam_existing' });
    expect(issued.familyId).toBe('fam_existing');
  });
});

describe('refreshTokens', () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let keyStore: JwksKeyStore;

  beforeEach(async () => {
    prisma = createMockPrisma();
    keyStore = new JwksKeyStore();
    // Signing needs a key in the store; generate a throwaway pair per test.
    await keyStore.generateKeyPair();
  });

  it('rotates the token and links the successor to the same family', async () => {
    prisma.session.findFirst.mockResolvedValueOnce(sessionOnly());
    prisma.user.findFirst.mockResolvedValueOnce(accountRow());

    const result = await refreshTokens(keyStore, prisma, 'raw-refresh-token-value');

    expect(result.accessToken).toBeTruthy();
    expect(result.refreshToken).not.toBe('raw-refresh-token-value');

    // Lookup is by hash, never by the raw value.
    expect(prisma.session.findFirst.mock.calls[0][0].where).toHaveProperty(
      'refreshTokenHash',
      hashRefreshToken('raw-refresh-token-value')
    );

    const successor = prisma.session.create.mock.calls[0][0].data;
    expect(successor.familyId).toBe('fam_1');
    expect(successor.refreshTokenHash).toBe(hashRefreshToken(result.refreshToken));

    const consumed = prisma.session.update.mock.calls[0][0].data;
    expect(consumed.replacedBy).toBe('ses_new');

    // The rotation uses three scopes because it has no JWT: the session by the hash
    // the caller presented, the account by the id that row names, everything else
    // under the tenant. A single joined query returned nothing under the policies.
    expect(prisma.user.findFirst.mock.calls[0][0].where).toEqual({ id: USER.id });
    expect(prisma.user.findFirst.mock.calls[0][0].select).not.toHaveProperty('userRoles');
    expect(prisma.user.findUnique.mock.calls[0][0].where).toEqual({ id: USER.id, tenantId: USER.tenantId });
    expect(prisma.user.findUnique.mock.calls[0][0].select).toHaveProperty('userRoles');
  });

  it('refuses a refresh if tenant membership disappeared during lookup', async () => {
    prisma.session.findFirst.mockResolvedValueOnce(sessionOnly());
    prisma.user.findFirst.mockResolvedValueOnce(accountRow());
    prisma.user.findUnique.mockResolvedValueOnce(null);
    await expect(refreshTokens(keyStore, prisma, 'stale-member')).rejects.toThrow(/invalid refresh token/i);
    expect(prisma.session.create).not.toHaveBeenCalled();
  });

  it('revokes the whole family when an already-rotated token is replayed', async () => {
    prisma.session.findFirst.mockResolvedValueOnce(sessionOnly({ replacedBy: 'ses_newer' }));
    prisma.user.findFirst.mockResolvedValueOnce(accountRow());

    await expect(refreshTokens(keyStore, prisma, 'raw-refresh-token-value')).rejects.toThrow(
      /invalid refresh token/i
    );
    expect(prisma.session.deleteMany).toHaveBeenCalledWith({
      where: { OR: [{ familyId: 'fam_1' }, { id: 'fam_1' }] },
    });
    expect(prisma.session.create).not.toHaveBeenCalled();
  });

  it('refuses to refresh for a deactivated user and kills their sessions', async () => {
    prisma.session.findFirst.mockResolvedValueOnce(sessionOnly());
    prisma.user.findFirst.mockResolvedValueOnce(accountRow({ isActive: false }));

    await expect(refreshTokens(keyStore, prisma, 'raw-refresh-token-value')).rejects.toThrow(
      /invalid refresh token/i
    );
    expect(prisma.session.deleteMany).toHaveBeenCalled();
    expect(prisma.session.create).not.toHaveBeenCalled();
  });

  it('refuses to refresh into a suspended workspace', async () => {
    prisma.session.findFirst.mockResolvedValueOnce(sessionOnly());
    // The tenant is a second read, inside the tenant scope: the account read
    // cannot include the relation while only the person is bound.
    prisma.user.findFirst.mockResolvedValueOnce(accountRow());
    prisma.tenant.findUnique.mockResolvedValueOnce({ ...TENANT, isActive: false });

    await expect(refreshTokens(keyStore, prisma, 'raw-refresh-token-value')).rejects.toThrow(
      /invalid refresh token/i
    );
    expect(prisma.session.create).not.toHaveBeenCalled();
  });

  it('drops an expired session instead of rotating it', async () => {
    prisma.session.findFirst.mockResolvedValueOnce(sessionOnly({ expiresAt: new Date(Date.now() - 1000) }));
    prisma.user.findFirst.mockResolvedValueOnce(accountRow());

    await expect(refreshTokens(keyStore, prisma, 'raw-refresh-token-value')).rejects.toThrow(
      /invalid refresh token/i
    );
    expect(prisma.session.deleteMany).toHaveBeenCalledWith({ where: { id: 'ses_1' } });
    expect(prisma.session.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown token', async () => {
    prisma.session.findFirst.mockResolvedValueOnce(null);
    await expect(refreshTokens(keyStore, prisma, 'nope')).rejects.toThrow(/invalid refresh token/i);
  });
});

describe('revokeSession', () => {
  it('matches the stored hash rather than the raw token', async () => {
    const prisma = createMockPrisma();
    prisma.session.findFirst.mockResolvedValueOnce({ id: 'ses_1' });

    await revokeSession(prisma, 'raw-token', USER.id);

    expect(prisma.session.findFirst.mock.calls[0][0].where).toEqual({
      refreshTokenHash: hashRefreshToken('raw-token'),
      userId: USER.id,
    });
    expect(prisma.session.delete).toHaveBeenCalledWith({ where: { id: 'ses_1' } });
  });

  it('revokes every session when no token is named (password change)', async () => {
    const prisma = createMockPrisma();
    await revokeSession(prisma, undefined, USER.id);
    expect(prisma.session.deleteMany).toHaveBeenCalledWith({ where: { userId: USER.id } });
  });
});

describe('loginWithKeycloak tenant binding', () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let keyStore: JwksKeyStore;
  const request = { requestContext: { set: vi.fn() } } as any;

  beforeEach(async () => {
    prisma = createMockPrisma();
    keyStore = new JwksKeyStore();
    await keyStore.generateKeyPair();
    vi.mocked(verifyKeycloakAccessToken).mockReset();
  });

  it('rejects a token with no tenant_id claim instead of picking an arbitrary tenant', async () => {
    delete process.env.DEFAULT_TENANT_SLUG;
    vi.mocked(verifyKeycloakAccessToken).mockResolvedValueOnce({
      sub: 'kc_1',
      email: 'rep@example.com',
    } as any);

    await expect(loginWithKeycloak(keyStore, prisma, request, 'kc-token', {})).rejects.toThrow(
      /tenant_id/i
    );
    expect(prisma.tenant.findFirst).not.toHaveBeenCalled();
    expect(prisma.user.upsert).not.toHaveBeenCalled();
  });

  it('binds the session to the tenant named in the claim', async () => {
    vi.mocked(verifyKeycloakAccessToken).mockResolvedValueOnce({
      sub: 'kc_1',
      email: 'rep@example.com',
      tenant_id: 'acme-gulf',
    } as any);

    const result = await loginWithKeycloak(keyStore, prisma, request, 'kc-token', {});

    expect(prisma.tenant.findUnique).toHaveBeenCalledWith({ where: { slug: 'acme-gulf' } });
    expect(prisma.tenant.findFirst).not.toHaveBeenCalled();
    expect('accessToken' in result).toBe(true);
  });

  it('denies new local and SSO login while a suspended identity awaits synchronization', async () => {
    prisma.user.findFirst.mockResolvedValueOnce(null);
    await expect(loginWithPassword(keyStore, prisma, request, USER.email, 'test-only', {})).rejects.toThrow();
    expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({isActive:true})}));
    vi.mocked(verifyKeycloakAccessToken).mockResolvedValueOnce({sub:'kc_1',email:USER.email,tenant_id:'acme-gulf'} as never);
    prisma.user.upsert.mockResolvedValueOnce({...USER,isActive:false});
    await expect(loginWithKeycloak(keyStore,prisma,request,'kc-token',{})).rejects.toThrow('suspended');
    expect(prisma.session.create).not.toHaveBeenCalled();
  });

  it('refuses a suspended workspace', async () => {
    vi.mocked(verifyKeycloakAccessToken).mockResolvedValueOnce({
      sub: 'kc_1',
      email: 'rep@example.com',
      tenant_id: 'acme-gulf',
    } as any);
    prisma.tenant.findUnique.mockResolvedValueOnce({ ...TENANT, isActive: false });

    await expect(loginWithKeycloak(keyStore, prisma, request, 'kc-token', {})).rejects.toThrow(
      /not active/i
    );
    expect(prisma.user.upsert).not.toHaveBeenCalled();
  });
});

describe('listWorkspacesForEmail', () => {
  // The public workspace picker is the first call of the sign-in journey, and it
  // runs before any tenant exists. On the eighth deploy drill it answered 500:
  // the read went through the tenant-guarded client, which refuses to run with no
  // tenant in scope. These cases pin both halves of the fix - the read happens
  // inside the email pin, and an unknown address is an empty list rather than an
  // error.
  it('binds the address it was given, inside one transaction', async () => {
    const prisma = createMockPrisma();
    prisma.$queryRaw = vi.fn(async () => []);

    await listWorkspacesForEmail(prisma, '  Nobody@Nowhere.Invalid ');

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const settingCall = prisma.$executeRawUnsafe.mock.calls[0] ?? [];
    expect(settingCall[1]).toBe('app.auth_email');
    expect(settingCall[2]).toBe('nobody@nowhere.invalid');
  });

  it('answers an address that belongs to no workspace with an empty list', async () => {
    const prisma = createMockPrisma();
    prisma.$queryRaw = vi.fn(async () => []);

    await expect(listWorkspacesForEmail(prisma, 'nobody@nowhere.invalid')).resolves.toEqual([]);
  });

  it('returns the workspaces the address is a member of, name and slug only', async () => {
    const prisma = createMockPrisma();
    prisma.$queryRaw = vi.fn(async () => [
      { tenantId: 'tnt_1', slug: 'acme-gulf', name: 'Acme Gulf' },
      { tenantId: 'tnt_2', slug: 'acme-europe', name: 'Acme Europe' },
    ]);

    await expect(listWorkspacesForEmail(prisma, 'rep@example.com')).resolves.toEqual([
      { tenantId: 'tnt_1', slug: 'acme-gulf', name: 'Acme Gulf' },
      { tenantId: 'tnt_2', slug: 'acme-europe', name: 'Acme Europe' },
    ]);
  });

  it('reads nothing at all for an empty address, rather than opening a transaction', async () => {
    const prisma = createMockPrisma();
    prisma.$queryRaw = vi.fn(async () => []);

    await expect(listWorkspacesForEmail(prisma, '   ')).resolves.toEqual([]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
