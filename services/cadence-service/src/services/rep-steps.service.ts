import { startEnrollment } from './start-enrollment.js';
import type { CadencePrisma } from '../prisma.js';
import type { CadenceStep } from '../../../../node_modules/.prisma/cadence-client/index.js';
import { stepDelayMs } from './enrollments.service.js';

type Owner = { tenantId: string; ownerId: string };
type Enrollment = { cadenceId: string; objectId: string; objectType: 'CONTACT' | 'LEAD'; startStep: number; restartFrom?: string };

// Positions in existing templates can start at zero or have gaps. The UI
// selects an ordinal. Waits add time without requiring a disposition.
export function nextAction(steps: CadenceStep[], startIndex: number, now: Date) {
  let scheduled = now.getTime();
  for (const step of steps.slice(startIndex)) {
    scheduled += stepDelayMs(step);
    if (step.type !== 'WAIT') return {
      stepPosition: step.position, stepType: step.type, scheduledAt: new Date(scheduled),
      status: 'AWAITING_REP' as const,
    };
  }
}

const orderBy = [{ position: 'asc' }, { id: 'asc' }] as const;
const template = { select: { name: true as const, steps: { orderBy: [...orderBy] } } };
const due = (owner: Owner, now: Date) => ({
  status: 'AWAITING_REP' as const, scheduledAt: { lte: now },
  enrollment: { ...owner, status: 'ACTIVE' as const, cadence: { tenantId: owner.tenantId, isActive: true } },
});

export function createRepStepsService(prisma: CadencePrisma) {
  return {
    templates(tenantId: string) {
      return prisma.cadenceTemplate.findMany({
        where: { tenantId, isActive: true },
        select: { id: true, name: true, objectType: true, steps: {
          orderBy: [...orderBy], select: { type: true, position: true },
        } },
        orderBy: { name: 'asc' },
      });
    },

    // Manual enrollment never enters the automatic email/SMS runner's PENDING pool.
    async enroll(owner: Owner, input: Enrollment) {
      const { cadenceId, objectId, objectType, startStep } = input;
      const cadence = await prisma.cadenceTemplate.findFirst({
        where: { tenantId: owner.tenantId, id: cadenceId, objectType, isActive: true }, ...template,
      });
      if (!cadence || new Set(cadence.steps.map(s => s.position)).size !== cadence.steps.length) return null;
      const first = nextAction(cadence.steps, startStep - 1, new Date());
      if (!first) return null;
      return startEnrollment(prisma, { ...owner, cadenceId, objectId, objectType }, first, input.restartFrom);
    },

    async list(owner: Owner, page = 1, after?: { scheduledAt: Date; id: string }) {
      const rows = await prisma.stepExecution.findMany({
        where: { ...due(owner, new Date()), ...(after && {
          OR: [{ scheduledAt: { gt: after.scheduledAt } }, { scheduledAt: after.scheduledAt, id: { gt: after.id } }],
        }) }, orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * 100, take: 100,
        include: { enrollment: { include: { cadence: template } } },
      });
      return rows.map(({ id, scheduledAt, stepPosition, stepType, enrollment }) => {
        const { objectType, objectId, cadence } = enrollment;
        const index = cadence.steps.findIndex(s => s.position === stepPosition);
        const step = cadence.steps[index];
        return { id, scheduledAt, objectType, objectId, type: stepType, sequence: cadence.name, ordinal: index + 1,
          subject: step?.subject || step?.taskTitle, body: step?.body };
      });
    },

    dispose(owner: Owner, id: string, disposition: string) {
      return prisma.$transaction(async tx => {
        const now = new Date();
        const where = { ...due(owner, now), id };
        const row = await tx.stepExecution.findFirst({ where, include: { enrollment: { include: { cadence: template } } } });
        if (!row) return false;
        const { enrollment, stepPosition } = row;
        const steps = enrollment.cadence.steps;
        const index = steps.findIndex(s => s.position === stepPosition);
        if (index < 0 || row.createdAt < enrollment.enrolledAt) return false;
        const valid = row.stepType === 'CALL_TASK' ? ['Connected', 'No answer', 'Voicemail', 'Busy']
          : ['EMAIL', 'SMS'].includes(row.stepType) ? ['Sent'] : ['Completed'];
        if (disposition !== 'Skipped' && !valid.includes(disposition)) return false;
        const next = nextAction(steps, index + 1, now);
        // Compare-and-set the active enrollment before advancing. A concurrent
        // reply, pause or second submit must never create two successors.
        const change = await tx.cadenceEnrollment.updateMany({
          where: {
            tenantId: owner.tenantId, ownerId: owner.ownerId,
            id: enrollment.id, status: 'ACTIVE', currentStep: stepPosition, enrolledAt: enrollment.enrolledAt,
            cadence: { tenantId: owner.tenantId, isActive: true },
          },
          data: next ? { currentStep: next.stepPosition } : { status: 'COMPLETED' },
        });
        if (!change.count) return false;
        await tx.stepExecution.update({ where: { id, status: 'AWAITING_REP', enrollmentId: enrollment.id }, data: {
          status: disposition === 'Skipped' ? 'SKIPPED' : 'EXECUTED', executedAt: now,
          ...(disposition === 'Sent' ? {} : { result: disposition }),
        } });
        if (next) await tx.stepExecution.create({ data: { ...next, enrollmentId: enrollment.id } });
        return true;
      });
    },
  };
}
