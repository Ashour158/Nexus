import { emailOutcomes, readReceipts } from './email-outcomes.js';
import type { CadencePrisma } from '../prisma.js';
import type { Prisma } from '../../../../node_modules/.prisma/cadence-client/index.js';

export function createCadencesService(prisma: CadencePrisma) {
  return {
    async listCadences(tenantId: string) {
      const rows = await prisma.cadenceTemplate.findMany({
        where: { tenantId },
        include: { _count: { select: { steps: true, enrollments: true } } },
        orderBy: { createdAt: 'desc' },
      });
      return rows.map((r) => ({
        ...r,
        stepCount: r._count.steps,
        enrollmentCount: r._count.enrollments,
      }));
    },

    async getCadence(tenantId: string, id: string) {
      return prisma.cadenceTemplate.findFirst({
        where: { tenantId, id },
        include: { steps: { orderBy: { position: 'asc' } } },
      });
    },

    async createCadence(
      tenantId: string,
      input: {
        name: string;
        description?: string;
        objectType: 'CONTACT' | 'LEAD';
        isActive?: boolean;
        exitOnReply?: boolean;
        exitOnMeeting?: boolean;
        autoEnrollTrigger?: string | null;
        steps: Array<{
          position: number;
          type: 'EMAIL' | 'CALL_TASK' | 'LINKEDIN_TASK' | 'SMS' | 'WAIT';
          delayDays?: number;
          delayHours?: number;
          subject?: string;
          body?: string;
          taskTitle?: string;
          variantB?: Record<string, unknown>;
        }>;
      }
    ) {
      return prisma.$transaction(async (tx) => {
        const cadence = await tx.cadenceTemplate.create({
          data: {
            tenantId,
            name: input.name,
            description: input.description ?? null,
            objectType: input.objectType,
            isActive: input.isActive ?? true,
            exitOnReply: input.exitOnReply ?? true,
            exitOnMeeting: input.exitOnMeeting ?? true,
            autoEnrollTrigger: input.autoEnrollTrigger ?? null,
          },
        });
        if (input.steps.length > 0) {
          await tx.cadenceStep.createMany({
            data: input.steps.map((s) => ({
              cadenceId: cadence.id,
              position: s.position,
              type: s.type,
              delayDays: s.delayDays ?? 0,
              delayHours: s.delayHours ?? 0,
              subject: s.subject ?? null,
              body: s.body ?? null,
              taskTitle: s.taskTitle ?? null,
              variantB: (s.variantB ?? undefined) as Prisma.InputJsonValue | undefined,
            })),
          });
        }
        return cadence;
      });
    },

    async updateCadence(
      tenantId: string,
      id: string,
      input: Partial<{
        name: string;
        description: string | null;
        objectType: 'CONTACT' | 'LEAD';
        isActive: boolean;
        exitOnReply: boolean;
        exitOnMeeting: boolean;
        autoEnrollTrigger: string | null;
      }>
    ) {
      const existing = await prisma.cadenceTemplate.findFirst({ where: { tenantId, id } });
      if (!existing) return null;
      return prisma.cadenceTemplate.update({
        where: { id, tenantId },
        data: { ...input, ...(input.isActive === true && { archivedAt: null }) },
      });
    },

    async deleteCadence(tenantId: string, id: string) {
      const existing = await prisma.cadenceTemplate.findFirst({ where: { tenantId, id } });
      if (!existing) return null;
      return prisma.cadenceTemplate.update({
        where: { id },
        data: { isActive: false, archivedAt: new Date() },
      });
    },

    async getAnalytics(tenantId: string, cadenceId: string) {
      const template = await prisma.cadenceTemplate.findFirst({ where: { tenantId, id: cadenceId }, select: { id: true } });
      if (!template) return null;
      const steps = await prisma.cadenceStep.findMany({ where: { cadenceId }, orderBy: { position: 'asc' } });
      const variant = () => ({ reached: 0, executed: 0, skipped: 0, failed: 0 });
      const empty = () => emailOutcomes([], new Map());
      const email = empty();
      const stats = new Map(steps.map(step => [step.position, {
        reached: 0, exited: 0, outcomes: empty(), A: variant(), B: variant(),
      }]));
      let totalEnrollments = 0;
      let after = '';
      // Keep retries for the same enrollment together, including across execution
      // pages. Never hold a database transaction open during receipt lookups.
      for (;;) {
        const batch = await prisma.cadenceEnrollment.findMany({
          where: { tenantId, cadenceId, id: { gt: after } },
          select: { id: true, status: true, currentStep: true },
          orderBy: { id: 'asc' }, take: 250,
        });
        if (!batch.length) break;
        totalEnrollments += batch.length;
        after = batch[batch.length - 1].id;
        for (const item of batch) {
          const stat = stats.get(item.currentStep);
          if (stat && item.status === 'EXITED') stat.exited++;
        }
        const seen = new Map<number, Set<string>>();
        let cursor = '';
        for (;;) {
          const rows = await prisma.stepExecution.findMany({
            where: { enrollmentId: { in: batch.map(e => e.id) }, id: { gt: cursor } },
            select: { id: true, enrollmentId: true, stepPosition: true, stepType: true,
              variant: true, status: true, result: true },
            orderBy: { id: 'asc' }, take: 1000,
          });
          if (!rows.length) break;
          cursor = rows[rows.length - 1].id;
          const receipts = await readReceipts(tenantId, rows);
          for (const row of rows) {
            const stat = stats.get(row.stepPosition);
            if (row.stepType === 'EMAIL') {
              const outcome = emailOutcomes([row], receipts);
              for (const key of Object.keys(outcome) as Array<keyof typeof outcome>) {
                email[key] += outcome[key];
                if (stat) stat.outcomes[key] += outcome[key];
              }
            }
            if (!stat) continue;
            const reached = seen.get(row.stepPosition) ?? new Set<string>();
            reached.add(row.enrollmentId);
            seen.set(row.stepPosition, reached);
            if (row.variant !== 'A' && row.variant !== 'B') continue;
            const v = stat[row.variant];
            v.reached++;
            if (row.status === 'EXECUTED') v.executed++;
            if (row.status === 'SKIPPED') v.skipped++;
            if (row.status === 'FAILED') v.failed++;
          }
          if (rows.length < 1000) break;
        }
        for (const [position, ids] of seen) stats.get(position)!.reached += ids.size;
        if (batch.length < 250) break;
      }
      const perStep = steps.map(step => {
        const { reached, exited, outcomes, A, B } = stats.get(step.position)!;
        return {
          position: step.position, type: step.type, reached,
          completionRate: totalEnrollments ? reached / totalEnrollments : 0,
          exitRate: totalEnrollments ? exited / totalEnrollments : 0,
          emailExecutions: outcomes.accepted + outcomes.delivered + outcomes.bounced,
          outcomes,
          abTest: step.variantB != null ? { enabled: true, variantA: A, variantB: B } : { enabled: false },
        };
      });
      return { totalEnrollments, perStep, email };
    },
  };
}
