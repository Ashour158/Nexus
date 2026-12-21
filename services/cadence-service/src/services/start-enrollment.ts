import type { CadencePrisma } from '../prisma.js';
import type { StepType } from '../../../../node_modules/.prisma/cadence-client/index.js';

type Identity = { tenantId: string; ownerId: string; objectType: 'CONTACT' | 'LEAD'; objectId: string; cadenceId: string };
type First = { stepType: StepType; stepPosition: number; scheduledAt: Date; status: 'PENDING' | 'AWAITING_REP' };

// The unique tuple spans the whole lifecycle. Keep execution history and use
// the prior run's enrollment timestamp as a single-use restart precondition.
export async function startEnrollment(db: CadencePrisma, identity: Identity, first: First, restartFrom?: string) {
  const { tenantId, cadenceId, objectId, ownerId, objectType } = identity;
  const tuple = { tenantId, cadenceId, objectId };
  const previous = await db.cadenceEnrollment.findFirst({ where: tuple });
  if (!previous) {
    if (restartFrom) return { outcome: 'blocked' as const };
    try {
      const row = await db.cadenceEnrollment.create({
        data: { ...identity, currentStep: first.stepPosition, executions: { create: first } },
      });
      return { ...row, outcome: 'enrolled' as const };
    } catch (error) {
      if ((error as { code?: string }).code !== 'P2002') throw error;
      const winner = await db.cadenceEnrollment.findFirst({ where: { ...identity, status: 'ACTIVE' } });
      return winner ? { outcome: 'already' as const } : { outcome: 'blocked' as const };
    }
  }
  if (previous.ownerId !== ownerId || previous.objectType !== objectType || previous.status === 'PAUSED') {
    return { outcome: 'blocked' as const };
  }
  if (previous.status === 'ACTIVE') return { ...previous, outcome: 'already' as const };
  if (!restartFrom) return { outcome: 'restart' as const, restartFrom: previous.enrolledAt.toISOString() };
  if (previous.enrolledAt.toISOString() !== restartFrom) return { outcome: 'blocked' as const };
  return db.$transaction(async tx => {
    const now = new Date(Math.max(Date.now(), previous.enrolledAt.getTime() + 1));
    const changed = await tx.cadenceEnrollment.updateMany({
      where: { ...identity, tenantId, id: previous.id, status: previous.status, enrolledAt: previous.enrolledAt },
      data: { currentStep: first.stepPosition, status: 'ACTIVE', enrolledAt: now, exitedAt: null, exitReason: null },
    });
    if (!changed.count) return { outcome: 'already' as const };
    await tx.stepExecution.updateMany({
      where: { enrollmentId: previous.id, enrollment: { tenantId }, status: { in: ['PENDING', 'AWAITING_REP'] } },
      data: { status: 'SKIPPED', result: 'prior run ended', executedAt: now },
    });
    await tx.stepExecution.create({ data: { enrollmentId: previous.id, createdAt: now, ...first } });
    const row = await tx.cadenceEnrollment.findFirstOrThrow({ where: { tenantId, id: previous.id } });
    return { ...row, outcome: 'restarted' as const };
  });
}
