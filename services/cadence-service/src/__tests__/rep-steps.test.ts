import { describe, it, expect, vi } from 'vitest';
import type { CadencePrisma } from '../prisma.js';
import { createRepStepsService } from '../services/rep-steps.service.js';

const owner = { tenantId: 'tenant', ownerId: 'rep' };
const steps = [
  { position: 0, type: 'EMAIL' },
  { position: 2, type: 'WAIT', delayDays: 2 },
  { position: 3, type: 'CALL_TASK', delayHours: 3 },
  { position: 7, type: 'LINKEDIN_TASK' },
];
const cadence = { name: 'Trial', steps };
const enrollment = { ...owner, cadence, enrolledAt: new Date(0), id: 'enroll', objectId: 'lead', objectType: 'LEAD' };
const input = { cadenceId: 'cad', objectType: 'LEAD' as const, objectId: 'lead', startStep: 2 };
function fixture(position = 0) {
  const row = { id: 'step', scheduledAt: new Date(), stepPosition: position, stepType: steps.find(s => s.position === position)?.type, createdAt: new Date(), enrollment };
  const db = {
    cadenceTemplate: { findFirst: vi.fn().mockResolvedValue(cadence) },
    cadenceEnrollment: { findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    stepExecution: {
      findFirst: vi.fn().mockResolvedValue(row), findMany: vi.fn().mockResolvedValue([row]),
      update: vi.fn(), create: vi.fn(),
    },
  };
  const transaction = { $transaction: (run: (tx: typeof db) => unknown) => run(db) };
  return { db, steps: createRepStepsService({ ...db, ...transaction } as unknown as CadencePrisma) };
}

describe('rep-owned cadence steps', () => {
  it('starts at an ordinal and carries consecutive delays without submitting a worker job', async () => {
    const { db, steps } = fixture();
    const start = Date.now();
    await steps.enroll(owner, input);
    expect(db.cadenceTemplate.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: 'tenant', id: 'cad', objectType: 'LEAD', isActive: true },
    }));
    const data = db.cadenceEnrollment.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ ...owner, currentStep: 3, executions: { create: { status: 'AWAITING_REP', stepPosition: 3 } } });
    expect(data.executions.create.scheduledAt.getTime()).toBeGreaterThanOrEqual(start + 51 * 3600000);
    expect(await steps.enroll(owner, { ...input, startStep: 5 })).toBeNull();
    expect(db.cadenceEnrollment.create).toHaveBeenCalledTimes(1);
  });

  it('filters due and disposition operations by tenant, owner, active enrollment and manual status', async () => {
    const { db, steps } = fixture();
    expect(await steps.list(owner)).toMatchObject([{ sequence: 'Trial', ordinal: 1, objectId: 'lead' }]);
    db.stepExecution.findFirst.mockResolvedValueOnce(null);
    expect(await steps.dispose(owner, 'other', 'Skipped')).toBe(false);
    for (const read of [db.stepExecution.findMany, db.stepExecution.findFirst]) {
      expect(read.mock.calls[0]![0].where).toMatchObject({
        status: 'AWAITING_REP', scheduledAt: { lte: expect.any(Date) }, enrollment: { ...owner, status: 'ACTIVE' },
      });
    }
    expect(db.cadenceEnrollment.updateMany).not.toHaveBeenCalled();
  });

  it('compares the current position atomically and schedules one manual successor', async () => {
    const { db, steps } = fixture(3);
    expect(await steps.dispose(owner, 'step', 'Connected')).toBe(true);
    expect(db.cadenceEnrollment.updateMany).toHaveBeenCalledWith({
      where: { ...owner, id: 'enroll', status: 'ACTIVE', currentStep: 3, enrolledAt: enrollment.enrolledAt,
        cadence: { tenantId: owner.tenantId, isActive: true } }, data: { currentStep: 7 },
    });
    expect(db.stepExecution.create.mock.calls[0]![0].data).toMatchObject({ status: 'AWAITING_REP', stepPosition: 7 });
    db.cadenceEnrollment.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await steps.dispose(owner, 'step', 'Connected')).toBe(false);
    expect(db.stepExecution.create).toHaveBeenCalledTimes(1);
  });

  it('completes the last step and persists a skip separately from successful execution', async () => {
    const { db, steps } = fixture(7);
    expect(await steps.dispose(owner, 'step', 'Skipped')).toBe(true);
    expect(db.stepExecution.update.mock.calls[0]![0].data).toMatchObject({ status: 'SKIPPED', result: 'Skipped' });
    expect(db.cadenceEnrollment.updateMany.mock.calls[0]![0].data).toEqual({ status: 'COMPLETED' });
    expect(db.stepExecution.create).not.toHaveBeenCalled();
  });
});
