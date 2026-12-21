import { startEnrollment } from './start-enrollment.js';
import { exitOnReply } from './signals.js';
import { TOPICS, type NexusProducer } from '@nexus/kafka';
import type { CadencePrisma } from '../prisma.js';

/** Total wait before a step fires: delayDays*24h + delayHours, in milliseconds. */
export function stepDelayMs(step: { delayDays?: number | null; delayHours?: number | null }): number {
  const days = step.delayDays ?? 0;
  const hours = step.delayHours ?? 0;
  return days * 24 * 60 * 60 * 1000 + hours * 60 * 60 * 1000;
}

export function createEnrollmentsService(prisma: CadencePrisma, producer: NexusProducer) {
  return {
    async enroll(
      tenantId: string,
      cadenceId: string,
      objectType: 'CONTACT' | 'LEAD',
      objectId: string,
      ownerId: string,
      restartFrom?: string,
    ) {
      const cadence = await prisma.cadenceTemplate.findFirst({
        where: { id: cadenceId, tenantId, objectType, isActive: true },
        include: { steps: { orderBy: { position: 'asc' } } },
      });
      const first = cadence?.steps[0];
      if (!first) return { outcome: 'blocked' as const };
      const enrolled = await startEnrollment(prisma, { tenantId, cadenceId, objectType, objectId, ownerId }, {
        stepPosition: first.position, stepType: first.type, scheduledAt: new Date(Date.now() + stepDelayMs(first)),
        status: 'PENDING',
      }, restartFrom);
      if (enrolled.outcome === 'enrolled' || enrolled.outcome === 'restarted') {
        await producer.publish(TOPICS.WORKFLOWS, {
          type: 'cadence.enrolled',
          tenantId,
          payload: { enrollmentId: enrolled.id, cadenceId, objectType, objectId },
        }).catch(err => console.error('cadence.enrolled publication failed', err));
      }
      return enrolled;
    },

    async listEnrollments(
      tenantId: string,
      cadenceId: string | undefined,
      objectId: string | undefined,
      status: 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'EXITED' | undefined,
      page: number,
      limit: number
    ) {
      const where = { tenantId, cadenceId, objectId, status };
      const [data, total] = await Promise.all([
        prisma.cadenceEnrollment.findMany({
          where,
          include: { cadence: true },
          orderBy: { enrolledAt: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
        prisma.cadenceEnrollment.count({ where }),
      ]);
      return { data, total, page, limit };
    },

    async pauseEnrollment(tenantId: string, enrollmentId: string) {
      return prisma.cadenceEnrollment.updateMany({
        where: { tenantId, id: enrollmentId, status: 'ACTIVE' },
        data: { status: 'PAUSED' },
      });
    },

    async resumeEnrollment(tenantId: string, enrollmentId: string) {
      const updated = await prisma.cadenceEnrollment.updateMany({
        where: { tenantId, id: enrollmentId, status: 'PAUSED' },
        data: { status: 'ACTIVE' },
      });
      if (!updated.count) return updated;
      const next = await prisma.stepExecution.findFirst({
        where: { enrollmentId, status: 'PENDING' },
        orderBy: { scheduledAt: 'asc' },
      });
      if (next) {
        await prisma.stepExecution.update({
          where: { id: next.id },
          data: { scheduledAt: new Date() },
        });
      }
      return updated;
    },

    async exitEnrollment(tenantId: string, enrollmentId: string, reason: string) {
      return prisma.cadenceEnrollment.updateMany({
        where: { tenantId, id: enrollmentId, status: { in: ['ACTIVE', 'PAUSED'] } },
        data: { status: 'EXITED', exitReason: reason, exitedAt: new Date() },
      });
    },

    /**
     * Force an ACTIVE enrollment's next PENDING step to run on the next poller
     * tick by pulling its scheduledAt forward to now (skipping any remaining
     * WAIT delay). The step runner picks it up and advances the chain from
     * there. Returns { advanced: boolean } — false when the enrollment is not
     * active or has no pending step.
     */
    async advanceEnrollment(tenantId: string, enrollmentId: string): Promise<{ advanced: boolean }> {
      const enrollment = await prisma.cadenceEnrollment.findFirst({
        where: { tenantId, id: enrollmentId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (!enrollment) return { advanced: false };
      const next = await prisma.stepExecution.findFirst({
        where: { enrollmentId, status: 'PENDING' },
        orderBy: { scheduledAt: 'asc' },
      });
      if (!next) return { advanced: false };
      await prisma.stepExecution.update({ where: { id: next.id }, data: { scheduledAt: new Date() } });
      return { advanced: true };
    },

    /**
     * Rule-based auto-enroll hook (B11). Enrolls one entity into every active
     * cadence whose `autoEnrollTrigger` matches `trigger` and whose objectType
     * matches the entity. Idempotent per (cadence, object): an existing ACTIVE
     * enrollment is skipped (not an error). Fully guarded — a single failing
     * enrollment never aborts the others. Returns the ids of cadences the entity
     * was newly enrolled into.
     */
    async autoEnroll(
      tenantId: string,
      trigger: string,
      entity: { objectType: 'CONTACT' | 'LEAD'; objectId: string; ownerId: string }
    ): Promise<{ enrolledCadenceIds: string[]; skipped: number }> {
      const cadences = await prisma.cadenceTemplate.findMany({
        where: {
          tenantId,
          isActive: true,
          autoEnrollTrigger: trigger,
          objectType: entity.objectType,
        },
        include: { steps: { orderBy: { position: 'asc' } } },
      });
      const enrolledCadenceIds: string[] = [];
      let skipped = 0;
      for (const cadence of cadences) {
        try {
          const first = cadence.steps[0];
          if (!first) { skipped++; continue; }
          const enrolled = await startEnrollment(prisma, { ...entity, tenantId, cadenceId: cadence.id }, {
            stepPosition: first.position, stepType: first.type, scheduledAt: new Date(Date.now() + stepDelayMs(first)),
            status: 'PENDING',
          });
          if (enrolled.outcome !== 'enrolled') { skipped++; continue; }
          await producer
            .publish(TOPICS.WORKFLOWS, {
              type: 'cadence.enrolled',
              tenantId,
              payload: { enrollmentId: enrolled.id, cadenceId: cadence.id, objectType: entity.objectType, objectId: entity.objectId, auto: true, trigger },
            })
            .catch(() => undefined);
          enrolledCadenceIds.push(cadence.id);
        } catch {
          // unique-constraint race or transient error: skip this cadence only
          skipped += 1;
        }
      }
      return { enrolledCadenceIds, skipped };
    },

    exitOnReply: (tenantId: string, payload: unknown) => exitOnReply(prisma, tenantId, payload),

    async eligible(tenantId: string, id: string) {
      const row = await prisma.stepExecution.findFirst({
        where: { id, enrollment: { tenantId, cadence: { tenantId, isActive: true } } },
        include: { enrollment: true },
      });
      if (!row || row.enrollment.status === 'EXITED' || row.createdAt < row.enrollment.enrolledAt) return false;
      if (row.enrollment.status === 'PAUSED' || row.status === 'PENDING') return null;
      return row.status === 'EXECUTED';
    },
  };
}
