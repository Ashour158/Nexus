import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';

vi.hoisted(() => {
  process.env.JWT_SECRET ??= 'test-jwt-secret-0123456789abcdef0123456789';
});

// Signing in on acceptance is exercised by session-auth's own tests; here we only
// need to prove acceptance delegates to it with the right identity.
vi.mock('./session-auth.js', () => ({
  loginWithPassword: vi.fn(async () => ({ accessToken: 'access-token', refreshToken: 'refresh-token' })),
}));

import { loginWithPassword } from './session-auth.js';
import {
  createInvitationsService,
  invitationStatus,
  MAX_INVITE_TTL_DAYS,
} from './invitations.service.js';

const NOW = new Date('2026-12-10T09:00:00.000Z');
const TENANT = 'tnt_1';
const ACTOR = 'usr_admin';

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
    invitedBy: ACTOR,
    acceptedBy: null,
    expiresAt: new Date('2026-12-17T09:00:00.000Z'),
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
    tenant: {
      findUnique: vi.fn(async () => ({ id: TENANT, name: 'Acme Gulf', slug: 'acme-gulf' })),
    },
    role: {
      findMany: vi.fn(async () => [{ id: 'role_rep' }]),
      findFirst: vi.fn(async () => ({ id: 'role_rep' })),
    },
    user: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async () => ({ id: 'usr_new', tenantId: TENANT, email: 'new.person@example.com' })),
    },
    department: { findFirst:vi.fn(async()=>({id:'dept'})) },
    level: { findFirst:vi.fn(async()=>({id:'level'})) },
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
    // acceptInvitation binds transaction-local settings before it reads: the
    // invite token first, because that is what makes the invitation row visible
    // under the policy, then the tenant the row names. The mock has to accept
    // that call and record it, otherwise the test never reaches its assertion.
    $executeRawUnsafe: vi.fn(async () => 1),
    $transaction: vi.fn(async (fn: any) => fn(prisma)),
  };
  return prisma;
}

function createService(prisma: ReturnType<typeof createMockPrisma>) {
  return createInvitationsService({
    prisma: prisma as any,
    keyStore: {} as any,
    frontendUrl: 'https://app.nexus.test/',
    now: () => NOW,
  });
}

describe('invitationStatus', () => {
  const base = invitationRow();

  it('is PENDING while the link is live', () => {
    expect(invitationStatus(base as any, NOW)).toBe('PENDING');
  });

  it('is EXPIRED once the clock passes the expiry', () => {
    expect(invitationStatus(base as any, new Date('2026-12-17T09:00:01.000Z'))).toBe('EXPIRED');
  });

  it('reports acceptance ahead of expiry, and revocation ahead of pending', () => {
    expect(invitationStatus({ ...base, acceptedAt: NOW } as any, new Date('2027-01-01T00:00:00Z'))).toBe('ACCEPTED');
    expect(invitationStatus({ ...base, revokedAt: NOW } as any, NOW)).toBe('REVOKED');
  });
});

describe('createInvitation', () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let service: ReturnType<typeof createService>;

  beforeEach(() => {
    prisma = createMockPrisma();
    service = createService(prisma);
  });

  it('separates invitation and organization permissions and scopes the placement to this tenant', async()=>{
    const draft={email:'new@example.com',departmentId:'dept',levelId:'level',jobTitle:'Specialist'};
    await expect(service.createInvitation(TENANT,ACTOR,draft,['users:invite'])).rejects.toThrow(/user management/i);
    await service.createInvitation(TENANT,ACTOR,draft,['*']);
    expect(prisma.department.findFirst).toHaveBeenCalledWith(expect.objectContaining({where:{id:'dept',tenantId:TENANT}}));
    expect(prisma.invitation.create.mock.calls[0][0].data).toMatchObject(draft);
    expect(prisma.outboxMessage.create.mock.calls[0][0].data.payload).not.toHaveProperty('departmentId');
  });

  it('creates a pending invitation, audits it, and queues the email', async () => {
    const result = await service.createInvitation(TENANT, ACTOR, { email: '  New.Person@Example.com ' });

    expect(result.resent).toBe(false);
    expect(result.invitation.email).toBe('new.person@example.com');
    expect(result.invitation.status).toBe('PENDING');

    // The token is NOT in the response. It is the whole of the authentication at
    // accept time, so it travels only in the email to the invited address.
    const asRecord = result as unknown as Record<string, unknown>;
    expect(asRecord.token).toBeUndefined();
    expect(asRecord.invitationUrl).toBeUndefined();

    const outbox = prisma.outboxMessage.create.mock.calls[0][0].data;
    const actionUrl: string = outbox.payload.actionUrl;
    const token = decodeURIComponent(actionUrl.split('token=')[1] ?? '');
    expect(token.length).toBeGreaterThan(20);

    // The raw token is never stored: only its hash.
    const created = prisma.invitation.create.mock.calls[0][0].data;
    expect(created.tokenHash).toBe(hash(token));
    expect(JSON.stringify(created)).not.toContain(token);
    expect(created.pendingEmail).toBe('new.person@example.com');

    expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
    expect(prisma.auditLog.create.mock.calls[0][0].data.action).toBe('INVITATION_CREATED');

    expect(outbox.topic).toBe('nexus.platform.notifications');
    expect(outbox.eventType).toBe('notification.requested');
    expect(outbox.headers).toMatchObject({ eventType: 'notification.requested', tenantId: TENANT, source: 'auth-service' });
    expect(outbox.payload.to).toBe('new.person@example.com');
    expect(outbox.payload.actionUrl).toContain(token);
  });

  it('falls back to the default role when the inviter does not choose one', async () => {
    await service.createInvitation(TENANT, ACTOR, { email: 'new.person@example.com' });
    expect(prisma.role.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: TENANT, name: 'SALES_REP', isSystem:true } })
    );
    expect(prisma.invitation.create.mock.calls[0][0].data.roleIds).toEqual(['role_rep']);
  });

  it('refuses to invite an address that already belongs to a member', async () => {
    prisma.user.findFirst.mockResolvedValueOnce({ id: 'usr_existing' });
    await expect(
      service.createInvitation(TENANT, ACTOR, { email: 'member@example.com' })
    ).rejects.toThrow(/already exists|conflict/i);
    expect(prisma.invitation.create).not.toHaveBeenCalled();
  });

  it('refuses roles that do not belong to this organisation', async () => {
    prisma.role.findMany.mockResolvedValueOnce([{ id: 'role_rep' }]);
    await expect(
      service.createInvitation(TENANT, ACTOR, { email: 'new.person@example.com', roleIds: ['role_rep', 'role_other_tenant'] })
    ).rejects.toThrow(/do not belong/i);
    expect(prisma.invitation.create).not.toHaveBeenCalled();
  });

  it('re-issues a pending invitation instead of stacking a second live link', async () => {
    prisma.invitation.findFirst.mockResolvedValueOnce(invitationRow());
    const result = await service.createInvitation(TENANT, ACTOR, { email: 'new.person@example.com' });

    expect(result.resent).toBe(true);
    expect(prisma.invitation.create).not.toHaveBeenCalled();
    const update = prisma.invitation.update.mock.calls[0][0].data;
    expect(update.sendCount).toEqual({ increment: 1 });
    const resentUrl: string = prisma.outboxMessage.create.mock.calls[0][0].data.payload.actionUrl;
    const resentToken = decodeURIComponent(resentUrl.split('token=')[1] ?? '');
    expect(update.tokenHash).toBe(hash(resentToken));
    expect(prisma.auditLog.create.mock.calls[0][0].data.action).toBe('INVITATION_RESENT');
  });

  it('rejects a lifetime beyond the maximum', async () => {
    await expect(
      service.createInvitation(TENANT, ACTOR, { email: 'new.person@example.com', expiresInDays: MAX_INVITE_TTL_DAYS + 1 })
    ).rejects.toThrow(/between 1 and/i);
  });

  it('rejects a malformed address before touching the database', async () => {
    await expect(service.createInvitation(TENANT, ACTOR, { email: 'not-an-email' })).rejects.toThrow(/valid email/i);
    expect(prisma.invitation.create).not.toHaveBeenCalled();
  });
});

describe('acceptInvitation', () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let service: ReturnType<typeof createService>;
  const token = 'b'.repeat(43);
  const request = { requestContext: { set: vi.fn() } } as any;
  const validInput = { token, password: 'Str0ng!Passw0rd9', firstName: 'Nour', lastName: 'Hassan' };

  beforeEach(() => {
    vi.mocked(loginWithPassword).mockClear();
    prisma = createMockPrisma();
    service = createService(prisma);
    prisma.invitation.findUnique.mockResolvedValue({
      ...invitationRow({ tokenHash: hash(token) }),
      tenant: { id: TENANT, slug: 'acme-gulf', name: 'Acme Gulf' },
    });
  });

  it('creates the approved profile atomically and checks the current manager',async()=>{
    const placement={departmentId:'dept',levelId:'level',managerId:'boss',jobTitle:'Specialist'};
    prisma.invitation.findUnique.mockResolvedValueOnce(invitationRow(placement));
    prisma.user.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({id:'boss'});
    await service.acceptInvitation(request,validInput,{});
    expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({where:{id:'boss',tenantId:TENANT,isActive:true}}));
    expect(prisma.user.create.mock.calls[0][0].data.profile.create).toEqual({...placement,tenantId:TENANT});
  });

  it('rejects a removed manager and a partially revoked role set', async()=>{
    prisma.invitation.findUnique.mockResolvedValueOnce(invitationRow({managerId:'removed'}));
    await expect(service.acceptInvitation(request,validInput,{})).rejects.toThrow(/active manager/i);
    prisma.invitation.findUnique.mockResolvedValueOnce(invitationRow({roleIds:['role_rep','removed']}));
    await expect(service.acceptInvitation(request,validInput,{})).rejects.toThrow(/no longer exist/i);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('creates the membership, consumes the link, and signs the person in', async () => {
    const result = await service.acceptInvitation(request, validInput, {});

    expect(result).toEqual({ accessToken: 'access-token', refreshToken: 'refresh-token' });

    const createdUser = prisma.user.create.mock.calls[0][0].data;
    expect(createdUser.email).toBe('new.person@example.com');
    expect(createdUser.firstName).toBe('Nour');
    expect(createdUser.userRoles.create).toEqual([{ roleId: 'role_rep' }]);
    expect(createdUser.passwordHash).toBeTruthy();
    expect(createdUser.passwordHash).not.toContain(validInput.password);

    const consumed = prisma.invitation.update.mock.calls[0][0].data;
    expect(consumed.acceptedAt).toEqual(NOW);
    expect(consumed.acceptedBy).toBe('usr_new');
    expect(consumed.pendingEmail).toBeNull();

    expect(prisma.auditLog.create.mock.calls[0][0].data.action).toBe('INVITATION_ACCEPTED');
    expect(loginWithPassword).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      request,
      'new.person@example.com',
      validInput.password,
      expect.anything(),
      'acme-gulf'
    );
  });

  it('binds the invite token before the lookup, and the tenant before the write', async () => {
    await service.acceptInvitation(request, validInput, {});

    const raw = prisma.$executeRawUnsafe.mock.calls;
    expect(raw).toHaveLength(2);
    // The token hash is what makes the invitation visible: the policy admits a
    // row only when "tokenHash" equals the bound value, so this has to be the
    // hash of the link that was presented, not the link itself.
    expect(raw[0]).toEqual(['SELECT set_config($1, $2, true)', 'app.invite_token', hash(token)]);
    // The tenant comes from the row the token admitted, not from the caller.
    expect(raw[1]).toEqual(['SELECT set_config($1, $2, true)', 'app.current_tenant_id', TENANT]);

    // Order is the property, not the calls: token bound, row found, tenant bound
    // from that row, then the write that consumes the link. A test that only
    // asserted the calls happened would pass on a version that read first.
    const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0];
    const bindToken = prisma.$executeRawUnsafe.mock.invocationCallOrder[0];
    const bindTenant = prisma.$executeRawUnsafe.mock.invocationCallOrder[1];
    expect(bindToken).toBeLessThan(order(prisma.invitation.findUnique));
    expect(order(prisma.invitation.findUnique)).toBeLessThan(bindTenant);
    expect(bindTenant).toBeLessThan(order(prisma.invitation.update));
    expect(bindTenant).toBeLessThan(order(prisma.user.create));
  });

  it('refuses an expired link and creates nobody', async () => {
    prisma.invitation.findUnique.mockResolvedValue({
      ...invitationRow({ tokenHash: hash(token), expiresAt: new Date('2026-12-01T00:00:00.000Z') }),
      tenant: { id: TENANT, slug: 'acme-gulf', name: 'Acme Gulf' },
    });
    await expect(service.acceptInvitation(request, validInput, {})).rejects.toThrow(/expired/i);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('refuses a revoked link', async () => {
    prisma.invitation.findUnique.mockResolvedValue({
      ...invitationRow({ tokenHash: hash(token), revokedAt: NOW, pendingEmail: null }),
      tenant: { id: TENANT, slug: 'acme-gulf', name: 'Acme Gulf' },
    });
    await expect(service.acceptInvitation(request, validInput, {})).rejects.toThrow(/withdrawn/i);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('refuses a link that was already used', async () => {
    prisma.invitation.findUnique.mockResolvedValue({
      ...invitationRow({ tokenHash: hash(token), acceptedAt: NOW }),
      tenant: { id: TENANT, slug: 'acme-gulf', name: 'Acme Gulf' },
    });
    await expect(service.acceptInvitation(request, validInput, {})).rejects.toThrow(/already accepted/i);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('refuses an unknown token', async () => {
    prisma.invitation.findUnique.mockResolvedValue(null);
    await expect(service.acceptInvitation(request, validInput, {})).rejects.toThrow(/not found/i);
  });

  it('refuses when the granted roles were deleted after the invite', async () => {
    prisma.role.findMany.mockResolvedValueOnce([]);
    await expect(service.acceptInvitation(request, validInput, {})).rejects.toThrow(/no longer exist/i);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('refuses a weak password', async () => {
    await expect(
      service.acceptInvitation(request, { ...validInput, password: 'short' }, {})
    ).rejects.toThrow(/password|12 characters/i);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('refuses when the address is already a member', async () => {
    prisma.user.findFirst.mockResolvedValueOnce({ id: 'usr_existing' });
    await expect(service.acceptInvitation(request, validInput, {})).rejects.toThrow(/already exists|conflict/i);
  });
});

describe('previewInvitation', () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let service: ReturnType<typeof createService>;
  const token = 'c'.repeat(43);

  beforeEach(() => {
    prisma = createMockPrisma();
    service = createService(prisma);
  });

  it('tells the invitee which organisation invited them', async () => {
    prisma.invitation.findUnique.mockResolvedValue({
      ...invitationRow({ tokenHash: hash(token) }),
      tenant: { name: 'Acme Gulf', slug: 'acme-gulf' },
    });
    const preview = await service.previewInvitation(token);
    expect(preview).toMatchObject({
      organisationName: 'Acme Gulf',
      organisationSlug: 'acme-gulf',
      email: 'new.person@example.com',
      status: 'PENDING',
      alreadyMember: false,
    });
  });

  it('reports a revoked link instead of pretending it works', async () => {
    prisma.invitation.findUnique.mockResolvedValue({
      ...invitationRow({ tokenHash: hash(token), revokedAt: NOW }),
      tenant: { name: 'Acme Gulf', slug: 'acme-gulf' },
    });
    await expect(service.previewInvitation(token)).rejects.toThrow(/withdrawn/i);
  });

  it('rejects an obviously invalid token without a database read', async () => {
    await expect(service.previewInvitation('short')).rejects.toThrow(/not valid/i);
    expect(prisma.invitation.findUnique).not.toHaveBeenCalled();
  });
});

describe('revokeInvitation', () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let service: ReturnType<typeof createService>;

  beforeEach(() => {
    prisma = createMockPrisma();
    service = createService(prisma);
  });

  it('clears the pending slot so the address can be invited again', async () => {
    prisma.invitation.findFirst.mockResolvedValueOnce(invitationRow());
    prisma.invitation.update.mockResolvedValueOnce(invitationRow({ revokedAt: NOW, pendingEmail: null }));

    const result = await service.revokeInvitation(TENANT, ACTOR, 'inv_1');
    expect(result.status).toBe('REVOKED');
    expect(prisma.invitation.update.mock.calls[0][0].data).toMatchObject({ revokedAt: NOW, pendingEmail: null });
    expect(prisma.auditLog.create.mock.calls[0][0].data.action).toBe('INVITATION_REVOKED');
  });

  it('will not revoke an accepted invitation', async () => {
    prisma.invitation.findFirst.mockResolvedValueOnce(invitationRow({ acceptedAt: NOW }));
    await expect(service.revokeInvitation(TENANT, ACTOR, 'inv_1')).rejects.toThrow(/already been accepted/i);
    expect(prisma.invitation.update).not.toHaveBeenCalled();
  });

  it('404s for an invitation in another tenant', async () => {
    prisma.invitation.findFirst.mockResolvedValueOnce(null);
    await expect(service.revokeInvitation(TENANT, ACTOR, 'inv_other')).rejects.toThrow(/not found/i);
  });
});

describe('listInvitations', () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let service: ReturnType<typeof createService>;

  beforeEach(() => {
    prisma = createMockPrisma();
    service = createService(prisma);
  });

  it('derives status per row and filters on it', async () => {
    prisma.invitation.findMany.mockResolvedValue([
      invitationRow({ id: 'inv_pending' }),
      invitationRow({ id: 'inv_expired', expiresAt: new Date('2026-12-01T00:00:00.000Z') }),
      invitationRow({ id: 'inv_accepted', acceptedAt: NOW }),
    ]);

    const all = await service.listInvitations(TENANT);
    expect(all.invitations.map((row) => row.status)).toEqual(['PENDING', 'EXPIRED', 'ACCEPTED']);

    prisma.invitation.findMany.mockResolvedValue([invitationRow({ id: 'inv_pending' })]);
    const pending = await service.listInvitations(TENANT, { status: 'PENDING' });
    expect(prisma.invitation.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { tenantId: TENANT, acceptedAt: null, revokedAt: null, expiresAt: { gt: NOW } },
    }));
    expect(pending.invitations.map((row) => row.id)).toEqual(['inv_pending']);
  });
});
