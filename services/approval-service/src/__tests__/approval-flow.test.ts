import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequestsService } from '../services/requests.service.js';
import { buildApprovalTimeline, renderApprovalTimelineText, type TimelineRequest } from '../services/timeline.js';

/**
 * Approval-flow tests for the parts that decide who may approve what:
 *   - a request can never be approved by the person who raised it;
 *   - a policy whose approver cannot be resolved is refused at creation instead
 *     of silently making the requester their own approver;
 *   - the timeline renders the levels, the quorum rule and who is still pending.
 */

type Row = Record<string, any>;

function makePrisma(seed: { policies?: Row[]; requests?: Row[]; steps?: Row[] } = {}) {
  const policies = seed.policies ?? [];
  const requests = seed.requests ?? [];
  const steps = seed.steps ?? [];

  const prisma: Row = {
    approvalPolicy: {
      findFirst: vi.fn(async ({ where }: any) =>
        policies.find((p) => p.id === where.id && p.tenantId === where.tenantId && p.isActive !== false) ?? null
      ),
      findMany: vi.fn(async () => policies),
    },
    approvalRequest: {
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `req_${requests.length + 1}`, ...data };
        requests.push(row);
        return row;
      }),
      findFirst: vi.fn(async ({ where }: any) => {
        const found = requests.find((r) => r.id === where.id && r.tenantId === where.tenantId);
        if (!found) return null;
        return { ...found, steps: steps.filter((s) => s.requestId === found.id), policy: policies[0] ?? null };
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const row = requests.find((r) => r.id === where.id);
        if (!row) throw new Error('not found');
        Object.assign(row, data);
        return row;
      }),
    },
    approvalStep: {
      createMany: vi.fn(async ({ data }: any) => {
        for (const row of data) steps.push({ id: `step_${steps.length + 1}`, ...row });
        return { count: data.length };
      }),
      findMany: vi.fn(async ({ where }: any) => steps.filter((s) => s.requestId === where.requestId)),
      update: vi.fn(async ({ where, data }: any) => {
        const row = steps.find((s) => s.id === where.id);
        if (!row) throw new Error('not found');
        Object.assign(row, data);
        return row;
      }),
    },
    $transaction: vi.fn(async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg))),
  };
  return prisma;
}

const producer = { publish: vi.fn(async () => undefined) };

beforeEach(() => {
  producer.publish.mockClear();
  // Approver resolution is a network call; keep it offline and deterministic.
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  delete process.env.INTERNAL_SERVICE_TOKEN;
  delete process.env.APPROVAL_ALLOW_UNRESOLVED_APPROVER;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.APPROVAL_ALLOW_UNRESOLVED_APPROVER;
});

describe('createRequest — approver integrity', () => {
  const policy = (steps: Row[]) => ({
    id: 'pol_1',
    tenantId: 't1',
    name: 'Discount approval',
    module: 'quote',
    isActive: true,
    steps,
  });

  it('creates the request when the policy names a real approver', async () => {
    const prisma = makePrisma({
      policies: [policy([{ order: 0, approverType: 'USER', approverId: 'manager_1' }])],
    });
    const svc = createRequestsService(prisma as never, producer as never);
    const created = await svc.createRequest('t1', 'pol_1', 'quote', 'q1', 'rep_1', { total: 5000 });
    expect(created).toBeTruthy();
    expect(producer.publish).toHaveBeenCalledWith(
      'nexus.automation.workflows',
      expect.objectContaining({ type: 'approval.request.created' })
    );
  });

  it('refuses a ROLE step it cannot resolve instead of defaulting to the requester', async () => {
    const prisma = makePrisma({
      policies: [policy([{ order: 0, approverType: 'ROLE', role: 'FINANCE_DIRECTOR' }])],
    });
    const svc = createRequestsService(prisma as never, producer as never);
    await expect(
      svc.createRequest('t1', 'pol_1', 'quote', 'q1', 'rep_1', { total: 5000 })
    ).rejects.toThrow(/cannot start.*role "FINANCE_DIRECTOR" could not be resolved/s);
    expect(prisma.approvalRequest.create).not.toHaveBeenCalled();
    expect(producer.publish).not.toHaveBeenCalled();
  });

  it('refuses a step whose explicit approver is the requester', async () => {
    const prisma = makePrisma({
      policies: [policy([{ order: 0, approverType: 'USER', approverId: 'rep_1' }])],
    });
    const svc = createRequestsService(prisma as never, producer as never);
    await expect(
      svc.createRequest('t1', 'pol_1', 'quote', 'q1', 'rep_1', { total: 5000 })
    ).rejects.toThrow(/APPROVER_UNRESOLVED|resolved to the requester/);
  });

  it('honours the documented escape hatch for a tenant mid-migration', async () => {
    process.env.APPROVAL_ALLOW_UNRESOLVED_APPROVER = 'true';
    const prisma = makePrisma({
      policies: [policy([{ order: 0, approverType: 'ROLE', role: 'FINANCE_DIRECTOR' }])],
    });
    const svc = createRequestsService(prisma as never, producer as never);
    const created = await svc.createRequest('t1', 'pol_1', 'quote', 'q1', 'rep_1', { total: 5000 });
    expect(created).toBeTruthy();
  });
});

describe('approve — self-approval guard', () => {
  function seededRequest() {
    const requests = [
      { id: 'req_1', tenantId: 't1', module: 'quote', recordId: 'q1', requestedBy: 'rep_1', status: 'PENDING', currentStep: 0, data: {} },
    ];
    const steps = [
      { id: 'step_1', requestId: 'req_1', order: 0, approverId: 'rep_1', status: 'PENDING', quorumMode: 'ALL', quorumSize: null },
    ];
    return { requests, steps };
  }

  it('refuses the requester even when a stale step lists them', async () => {
    const seed = seededRequest();
    const prisma = makePrisma(seed);
    const svc = createRequestsService(prisma as never, producer as never);
    await expect(svc.approve('t1', 'req_1', 'rep_1')).rejects.toMatchObject({
      code: 'SELF_APPROVAL',
      statusCode: 403,
    });
    expect(seed.steps[0].status).toBe('PENDING');
  });

  it.each(['approve', 'reject'] as const)('prevents a stale discount step from letting its owner %s', async action => {
    const seed = seededRequest();
    seed.requests[0].module = 'quote.discount_request';
    seed.requests[0].data = { ownerId: 'boss_1' };
    seed.steps[0].approverId = 'boss_1';
    const svc = createRequestsService(makePrisma(seed) as never, producer as never);
    await expect(svc[action]('t1', 'req_1', 'boss_1', 'review')).rejects.toMatchObject({
      code: 'SELF_APPROVAL', statusCode: 403,
    });
    expect(seed.steps[0].status).toBe('PENDING');
  });

  it('lets a different approver decide', async () => {
    const seed = seededRequest();
    seed.steps[0].approverId = 'boss_1';
    const prisma = makePrisma(seed);
    const svc = createRequestsService(prisma as never, producer as never);
    const result = await svc.approve('t1', 'req_1', 'boss_1', 'ok');
    expect(result).toBeTruthy();
    expect(seed.steps[0].status).toBe('APPROVED');
    expect(seed.requests[0].status).toBe('APPROVED');
  });

  it.each(['approved', 'rejected'])('attributes a credit hold %s event to the deciding manager', async action => {
    const seed = seededRequest();
    seed.steps[0].approverId = 'boss_1';
    seed.requests[0].module = 'finance.credit_hold';
    const svc = createRequestsService(makePrisma(seed) as never, producer as never);
    if (action === 'approved') await svc.approve('t1', 'req_1', 'boss_1', 'ok');
    else await svc.reject('t1', 'req_1', 'boss_1', 'declined');
    expect(producer.publish).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      type: 'approval.request.' + action,
      payload: expect.objectContaining({ requestId: 'req_1', recordId: 'q1', [action + 'ById']: 'boss_1' }),
    }));
  });

  it('refuses a reject by the requester too', async () => {
    const seed = seededRequest();
    const prisma = makePrisma(seed);
    const svc = createRequestsService(prisma as never, producer as never);
    await expect(svc.reject('t1', 'req_1', 'rep_1', 'no')).rejects.toMatchObject({ code: 'SELF_APPROVAL' });
  });
});

describe('approval timeline', () => {
  const request: TimelineRequest = {
    id: 'req_1',
    tenantId: 't1',
    module: 'quote',
    recordId: 'q1',
    requestedBy: 'rep_1',
    status: 'PENDING',
    currentStep: 1,
    createdAt: new Date('2026-12-10T07:00:00Z'),
    updatedAt: new Date('2026-12-10T08:00:00Z'),
    policy: { name: 'Discount approval' },
    steps: [
      { order: 0, approverId: 'boss_1', status: 'APPROVED', comment: 'fine by me', actionedAt: new Date('2026-12-10T07:30:00Z'), quorumMode: 'ALL' },
      { order: 1, approverId: 'cfo_1', status: 'PENDING', quorumMode: 'ANY' },
      { order: 1, approverId: 'vp_1', status: 'PENDING', quorumMode: 'ANY' },
    ],
  };

  it('explains the request, each level and each decision', () => {
    const text = renderApprovalTimelineText(request);
    expect(text).toContain('Nexus approval timeline');
    expect(text).toContain('Requested approval for quote q1 under the policy "Discount approval".');
    expect(text).toContain('Level 1: boss_1 (single approver).');
    expect(text).toContain('boss_1 approved: "fine by me".');
    expect(text).toContain('Level 2: cfo_1, vp_1 (any one of them may decide).');
    expect(text).toContain('Waiting on: cfo_1, vp_1');
  });

  it('states the quorum rule for each level mode', () => {
    const all = buildApprovalTimeline({
      ...request,
      steps: [
        { order: 0, approverId: 'a', status: 'PENDING', quorumMode: 'ALL' },
        { order: 0, approverId: 'b', status: 'PENDING', quorumMode: 'ALL' },
      ],
    });
    expect(all[1].message).toContain('all of them must agree');

    const nOfM = buildApprovalTimeline({
      ...request,
      steps: [
        { order: 0, approverId: 'a', status: 'PENDING', quorumMode: 'N_OF_M', quorumSize: 2 },
        { order: 0, approverId: 'b', status: 'PENDING', quorumMode: 'N_OF_M', quorumSize: 2 },
        { order: 0, approverId: 'c', status: 'PENDING', quorumMode: 'N_OF_M', quorumSize: 2 },
      ],
    });
    expect(nOfM[1].message).toContain('2 of them must agree');
  });

  it('closes the history with the final status', () => {
    const decided = buildApprovalTimeline({ ...request, status: 'REJECTED' });
    expect(decided[decided.length - 1]).toMatchObject({ kind: 'closed', message: 'Request is rejected.' });
  });
});
