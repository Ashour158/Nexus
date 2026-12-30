/**
 * The review interception is a governance guard like the validation and
 * field-permission guards in write-guards.ts, and it must honour the same
 * posture switch.
 *
 * Default (NEXUS_GOVERNANCE_FAIL_CLOSED unset): an evaluation fault must not
 * block a save, so the write proceeds and the fault is logged.
 *
 * Fail-closed: the same fault must deny, because a review step that silently
 * does not happen is a control the customer believes exists and does not.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { interceptForReview } from '../review-process.js';

const INPUT = {
  tenantId: 'tenant-1',
  module: 'contact',
  recordId: 'c-1',
  changes: { firstName: 'Ahmed' },
  submittedById: 'user-1',
};

function prismaThatThrows(): any {
  return {
    reviewProcessConfig: {
      findFirst: vi.fn().mockRejectedValue(new Error('governance table unavailable')),
    },
    pendingChange: { create: vi.fn() },
  };
}

function prismaWithConfig(fields: string[]): any {
  return {
    reviewProcessConfig: { findFirst: vi.fn().mockResolvedValue({ fields }) },
    $transaction: async function (this: unknown, run: (tx: unknown) => unknown) { return run(this); },
    $queryRaw: vi.fn().mockResolvedValue([{ updatedAt: new Date(1000) }]),
    pendingChange: { create: vi.fn().mockResolvedValue({ id: 'pc-1' }) },
  };
}

afterEach(() => {
  delete process.env.NEXUS_GOVERNANCE_FAIL_CLOSED;
  vi.restoreAllMocks();
});

describe('interceptForReview governance posture', () => {
  it('lets the write through and logs when the lookup faults, by default', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await interceptForReview(prismaThatThrows(), INPUT);
    expect(result).toBeNull();
    expect(warn).toHaveBeenCalled();
  });

  it('denies with GOVERNANCE_UNAVAILABLE when the lookup faults and the posture is fail-closed', async () => {
    process.env.NEXUS_GOVERNANCE_FAIL_CLOSED = 'true';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(interceptForReview(prismaThatThrows(), INPUT)).rejects.toMatchObject({
      name: 'GovernanceUnavailableError',
      code: 'GOVERNANCE_UNAVAILABLE',
    });
  });

  it('still diverts a gated change into a pending change when the config reads', async () => {
    const prisma = prismaWithConfig(['firstName']);
    const result = await interceptForReview(prisma, INPUT);
    expect(result).toEqual({ pendingChangeId: 'pc-1' });
  });

  it('still lets an ungated change through when the module has a config', async () => {
    const prisma = prismaWithConfig(['annualRevenue']);
    const result = await interceptForReview(prisma, INPUT);
    expect(result).toBeNull();
  });
});

it('never permits a known review to fall through on stale input or a storage fault', async () => {
  const prisma = prismaWithConfig(['firstName']);
  for (const ifMatch of ['*', 'W/"1970-01-01T00:00:01.000Z"', '"1970-01-01T00:00:02.000Z"']) {
    await expect(interceptForReview(prisma, { ...INPUT, ifMatch })).rejects.toMatchObject({ code: 'STALE_RECORD' });
  }
  expect(prisma.pendingChange.create).not.toHaveBeenCalled();
  prisma.pendingChange.create.mockRejectedValueOnce(new Error('storage unavailable'));
  await expect(interceptForReview(prisma, INPUT)).rejects.toThrow('storage unavailable');
  expect(prisma.pendingChange.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ baseRevision: new Date(1000) }),
  }));
});
