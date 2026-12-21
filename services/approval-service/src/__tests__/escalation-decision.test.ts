import { describe, expect, it, vi } from 'vitest';
import { createRequestsService, escalatePendingRequests, escalationApprover } from '../services/requests.service.js';

describe('approval escalation recovery (no dead-end trap)', () => {
  it('creates a live fallback PENDING step when escalating a stale request', async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const create = vi.fn(async () => ({ id: 'step_fallback' }));
    const update = vi.fn(async () => ({ id: 'req_1', status: 'ESCALATED', currentStep: 2 }));
    const client = {
      approvalRequest: {
        findMany: vi.fn(async () => [
          {
            id: 'req_1',
            tenantId: 'tenant_1',
            module: 'quote',
            recordId: 'q_1',
            requestedBy: 'rep_1',
            currentStep: 1,
            steps: [{ id: 'step_1', order: 1, approverId: 'mgr_1', status: 'PENDING' }],
          },
        ]),
        update,
      },
      approvalStep: { updateMany, create },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ approvalStep: { updateMany, create }, approvalRequest: { update } })
      ),
    };
    const producer = { publish: vi.fn(async () => {}) };

    const count = await escalatePendingRequests(
      client as never,
      producer as never,
      new Date()
    );

    expect(count).toBe(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { requestId: 'req_1', status: 'PENDING' },
      data: { status: 'SKIPPED' },
    });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        requestId: 'req_1',
        order: 2,
        status: 'PENDING',
        quorumMode: 'ANY',
        quorumSize: 1,
      }),
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'req_1', tenantId: 'tenant_1', status: 'PENDING', currentStep: 1 },
      data: { status: 'ESCALATED', currentStep: 2 },
    });
  });

  it('allows approving an ESCALATED request via its live fallback step', async () => {
    const updatedSteps = [
      { id: 'step_1', order: 1, approverId: 'mgr_1', status: 'SKIPPED', quorumMode: 'ALL', quorumSize: null },
      { id: 'step_2', order: 2, approverId: 'vp_1', status: 'APPROVED', quorumMode: 'ANY', quorumSize: 1 },
    ];
    const prisma = {
      approvalRequest: {
        findFirst: vi.fn(async () => ({
          id: 'req_1',
          tenantId: 'tenant_1',
          module: 'quote',
          recordId: 'q_1',
          requestedBy: 'rep_1',
          status: 'ESCALATED',
          currentStep: 2,
          steps: [
            { id: 'step_1', order: 1, approverId: 'mgr_1', status: 'SKIPPED', quorumMode: 'ALL', quorumSize: null },
            { id: 'step_2', order: 2, approverId: 'vp_1', status: 'PENDING', quorumMode: 'ANY', quorumSize: 1 },
          ],
        })),
        update: vi.fn(async () => ({ id: 'req_1', status: 'APPROVED' })),
      },
      approvalStep: {
        update: vi.fn(async () => ({ id: 'step_2', status: 'APPROVED' })),
        findMany: vi.fn(async () => updatedSteps),
      },
    };
    const producer = { publish: vi.fn(async () => {}) };
    const svc = createRequestsService(prisma as never, producer as never);

    const res = await svc.approve('tenant_1', 'req_1', 'vp_1', 'Approved after escalation');

    expect(res).toBeTruthy();
    expect(prisma.approvalStep.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'step_2', requestId: 'req_1', status: 'PENDING', approverId: 'vp_1' }),
        data: expect.objectContaining({ status: 'APPROVED' }),
      })
    );
    expect(prisma.approvalRequest.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'req_1' },
        data: expect.objectContaining({ status: 'APPROVED' }),
      })
    );
  });
});

it('visits the 101st overdue request once without bypassing required quote votes', async () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({
    tenantId: 'tenant', id: String(i).padStart(3, '0'), module: 'quote', currentStep: 1,
    status: 'PENDING', data: { quoteVersion: 1, requiredApprovalLevel: 2 },
  }));
  const db = {
    approvalStep: { updateMany: vi.fn() },
    approvalRequest: {
      findMany: async ({ where, take }: { where: { id?: { gt: string } }; take: number }) =>
        rows.filter(r => r.status === 'PENDING' && r.id > (where.id?.gt ?? '')).slice(0, take),
      update: async ({ where }: { where: { id: string; status: string } }) => {
        const row = rows.find(r => r.id === where.id && r.status === where.status);
        if (!row) throw Error('already resolved');
        row.status = 'ESCALATED';
      },
    },
    $transaction: async (fn: (db: unknown) => Promise<void>) => fn(db),
  };
  const producer = { publish: vi.fn() };
  const sweep = () => escalatePendingRequests(db as never, producer as never, new Date());
  expect(await sweep()).toBe(101);
  expect(await sweep()).toBe(0);
  expect(producer.publish).toHaveBeenCalledTimes(101);
  expect(rows[100]?.status).toBe('ESCALATED');
  expect(db.approvalStep.updateMany).not.toHaveBeenCalled();
});

describe('escalation approver and event (P1 regressions)', () => {
  const sweepFor = (steps: Array<{ id: string; order: number; approverId: string; status: string }>, requestedBy = 'rep_1') => {
    const create = vi.fn(async () => ({ id: 'step_new' }));
    const update = vi.fn(async () => ({}));
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const client = {
      approvalRequest: {
        findMany: vi.fn(async () => [{
          id: 'req_9', tenantId: 'tenant_1', module: 'deal', recordId: 'd_1', requestedBy, currentStep: 1, data: null, steps,
        }]),
        update,
      },
      approvalStep: { updateMany, create },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ approvalStep: { updateMany, create }, approvalRequest: { update } })),
    };
    const producer = { publish: vi.fn(async () => {}) };
    const log = { warn: vi.fn() };
    return { client, producer, log, create, update };
  };

  it('never assigns an escalation to a placeholder approver no inbox can match', async () => {
    vi.stubEnv('APPROVAL_ESCALATION_FALLBACK_APPROVER', '');
    const { client, producer, log, create, update } = sweepFor([{ id: 's1', order: 1, approverId: 'rep_1', status: 'PENDING' }]);
    expect(await escalatePendingRequests(client as never, producer as never, new Date(), log)).toBe(0);
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(producer.publish).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req_9' }), 'approval request not escalated');
    vi.unstubAllEnvs();
  });

  it.each([
    [[{ id: 'vp', eligible: true }], 'vp'],
    [[], 'mgr'],
    [[{ id: 'foreign', eligible: true }], 'mgr'],
    [[{ id: 'vp', eligible: false }], 'mgr'],
  ] as const)('checks tenant eligibility before assigning an environment fallback %j', async (data, expected) => {
    vi.stubEnv('APPROVAL_ESCALATION_FALLBACK_APPROVER', 'vp');
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'fixture-only');
    const lookup = vi.fn(async () => Response.json({ success: true, data }));
    vi.stubGlobal('fetch', lookup);
    try {
      const { client, producer, create } = sweepFor([{ id: 's1', order: 1, approverId: 'mgr', status: 'PENDING' }]);
      await escalatePendingRequests(client as never, producer as never, new Date());
      expect(lookup).toHaveBeenCalledWith(expect.stringContaining('/internal/statement-names'), expect.objectContaining({
        headers: expect.objectContaining({ 'x-tenant-id': 'tenant_1' }),
        body: JSON.stringify({ ids: ['vp'], approvalOwnersOnly: true }),
      }));
      expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ approverId: expected }) });
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });

  it('publishes the step the request was escalated to, not the one it left', async () => {
    const { client, producer } = sweepFor([{ id: 's1', order: 1, approverId: 'mgr_1', status: 'PENDING' }]);
    await escalatePendingRequests(client as never, producer as never, new Date());
    expect(producer.publish).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      type: 'approval.request.escalated', payload: expect.objectContaining({ currentStep: 2 }),
    }));
  });

  it('chooses the highest-level independent approver whatever order the rows arrive in', () => {
    const steps = [
      { order: 3, approverId: 'vp_1' }, { order: 1, approverId: 'mgr_1' }, { order: 2, approverId: 'dir_1' },
    ];
    expect(escalationApprover({ requestedBy: 'rep_1', steps }, undefined, '')).toBe('vp_1');
    expect(escalationApprover({ requestedBy: 'vp_1', steps }, undefined, '')).toBe('dir_1');
    expect(escalationApprover({ requestedBy: 'rep_1', steps }, 'vp_1', '')).toBe('dir_1');
    expect(escalationApprover({ requestedBy: 'rep_1', steps }, undefined, 'cfo_1')).toBe('cfo_1');
    expect(escalationApprover({ requestedBy: 'cfo_1', steps }, undefined, 'cfo_1')).toBeNull();
  });
});
