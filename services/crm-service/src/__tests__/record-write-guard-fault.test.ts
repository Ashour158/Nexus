/**
 * The record-write guard's scope-resolution FAULT path.
 *
 * WHAT IS PROVEN
 *   1. With NEXUS_GOVERNANCE_FAIL_CLOSED on, a scope lookup that throws refuses
 *      with GovernanceUnavailableError (503) instead of returning ok:true. A
 *      caller whose scope is `own` can no longer PATCH a record owned by someone
 *      else during a database or token fault.
 *   2. With the switch off, the write still proceeds - historical behaviour -
 *      but it leaves a warning naming the module, the record and the tenant.
 *
 * THE GUARD IS REAL: only its neighbours are replaced (the lock, the sharing
 * decision and the team resolver), so the block under test is the shipped one.
 * A stub of guardRecordWrite would prove nothing about guardRecordWrite.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/record-lock.js', () => ({
  lockBlockingWrite: async () => null,
}));

vi.mock('../lib/sharing.js', () => ({
  loadRecordForAccess: async () => ({ id: 'rec-1', ownerId: 'someone-else', tenantId: 'tenant-1' }),
  canAccessRecord: async () => true,
}));

vi.mock('../lib/team-resolver.js', () => ({
  resolveTeamMemberIds: async () => [],
}));

const TENANT = 'tenant-1';
const CALLER = 'caller-1';
const RECORD = 'rec-1';

function jwtWithOwnScope(): any {
  return {
    sub: CALLER,
    tenantId: TENANT,
    email: 'caller@example.com',
    roles: ['SALES_REP'],
    // `:own` puts the guard on the ownership branch, which is the branch whose
    // lookup is made to throw below.
    permissions: ['accounts:read:own'],
  };
}

/** A prisma whose ownership lookup throws, and whose other models are unused. */
function prismaThatThrowsOnScopeLookup(): any {
  return {
    account: {
      findFirst: async () => {
        throw new Error('connection terminated unexpectedly');
      },
    },
  };
}

describe('record-write guard, scope-resolution fault', () => {
  let warn: any;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    delete process.env.NEXUS_GOVERNANCE_FAIL_CLOSED;
  });

  it('refuses with 503 when the scope lookup throws and governance is fail-closed', async () => {
    process.env.NEXUS_GOVERNANCE_FAIL_CLOSED = 'true';
    const { guardRecordWrite } = await import('../lib/record-write-guard.js');
    const { GovernanceUnavailableError } = await import('../lib/governance-mode.js');

    await expect(
      guardRecordWrite(prismaThatThrowsOnScopeLookup(), jwtWithOwnScope(), 'account', RECORD)
    ).rejects.toBeInstanceOf(GovernanceUnavailableError);

    // The 503 the other write guards produce, not a new error type.
    const err = await guardRecordWrite(prismaThatThrowsOnScopeLookup(), jwtWithOwnScope(), 'account', RECORD).catch(
      (e) => e
    );
    expect((err as { statusCode?: number }).statusCode).toBe(503);
    expect((err as { code?: string }).code).toBe('GOVERNANCE_UNAVAILABLE');
  });

  it('allows the write when the switch is off, and says so with the module, record and tenant', async () => {
    delete process.env.NEXUS_GOVERNANCE_FAIL_CLOSED;
    const { guardRecordWrite } = await import('../lib/record-write-guard.js');

    const result = await guardRecordWrite(prismaThatThrowsOnScopeLookup(), jwtWithOwnScope(), 'account', RECORD);

    expect(result, 'the switch is off, so a resolution fault still allows the write').toEqual({ ok: true });
    expect(warn, 'the fault allowed a write and left no trace at all').toHaveBeenCalled();
    const [, context] = warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(context).toMatchObject({ module: 'account', recordId: RECORD, tenantId: TENANT });
  });
});
