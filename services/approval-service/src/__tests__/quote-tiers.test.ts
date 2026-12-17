import { describe, expect, it, vi } from 'vitest';
import { createRequestsService } from '../services/requests.service.js';

function approval(actors: string[]) {
  const steps = actors.map((approverId, order) => ({ approverId, order, approverType: 'USER' }));
  const create = vi.fn(async () => ({ id: 'approval' }));
  const tx = { approvalRequest: { create }, approvalStep: { createMany: vi.fn() } };
  const prisma = {
    approvalPolicy: { findFirst: async () => ({ steps }) },
    $transaction: (fn: (tx: unknown) => unknown) => fn(tx),
    approvalRequest: { findFirst: async () => ({ id: 'approval' }) },
  };
  const service = createRequestsService(prisma as never, { publish: vi.fn() } as never);
  return () => service.createRequest('t', 'p', 'quote', 'quote', 'rep', {
    quoteVersion: 2, requiredApprovalLevel: 2, requiredApprovers: ['mgr', 'director'],
  });
}

describe('Quote workflow binding', () => {
  it('refuses an insufficient, duplicated or incorrectly assigned decision chain', async () => {
    await expect(approval(['mgr'])()).rejects.toThrow('levels');
    await expect(approval(['mgr', 'mgr'])()).rejects.toThrow('independent');
    await expect(approval(['mgr', 'peer'])()).rejects.toThrow('required approver');
    await expect(approval(['mgr', 'director'])()).resolves.toMatchObject({ id: 'approval' });
  });

  it('emits the actual decision actor alongside the request id and record id', async () => {
    const publish = vi.fn();
    const req = { id: 'id', module: 'quote', recordId: 'q', requestedBy: 'rep', status: 'PENDING',
      data: { quoteVersion: 2 }, steps: [{ id: 'step', order: 0, approverId: 'mgr', status: 'PENDING' }] };
    const service = createRequestsService({
      approvalRequest: { findFirst: async () => req, update: vi.fn() },
      approvalStep: { update: vi.fn(), findMany: async () => [{ ...req.steps[0], status: 'APPROVED' }] },
    } as never, { publish } as never);
    await service.approve('t', 'id', 'mgr');
    expect(publish).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      type: 'approval.request.approved',
      payload: expect.objectContaining({ approvedById: 'mgr', requestId: 'id', recordId: 'q' }),
    }));
  });
});
