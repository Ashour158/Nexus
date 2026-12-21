import { describe, expect, it, vi } from 'vitest';
import { createRequestsService, escalatePendingRequests } from '../services/requests.service.js';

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
