/**
 * CommandCenter journey CRUD + enrollment service.
 *
 * Additive alongside the marketing `journeys.service.ts` — this drives the
 * long-running, step-based CommandJourney / CommandJourneyEnrollment models.
 */
import { randomBytes } from 'node:crypto';
import { NotFoundError, ValidationError } from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import type { WorkflowPrisma } from '../prisma.js';
import { parseSteps } from '../engine/journey-steps.js';

export function validateJourney(entity: string, trigger: unknown, raw: unknown, active: boolean) {
  const steps = parseSteps(raw);
  const ids = new Set(steps.map(s => s.id));
  if (!Array.isArray(raw) || raw.length !== steps.length || ids.size !== steps.length || ids.has('')) {
    throw new ValidationError('Each step needs a unique ID.');
  }
  const positions = new Map(steps.map((s,i)=>[s.id,i]));
  for (const [index,step] of steps.entries()) {
    if (step.branches != null && !Array.isArray(step.branches)) throw new ValidationError('Expected a list of branches.');
    if (active && step.type === 'WAIT') {
      const c = step.config ?? {};
      const positive = [c.delayHours,c.delayDays,c.amount,c.durationMs].some(v=>typeof v==='number' && Number.isFinite(v) && v>0);
      if (!positive && !(typeof c.untilDate==='string' && Number.isFinite(Date.parse(c.untilDate)))) {
        throw new ValidationError('Choose a positive wait duration or a date.');
      }
    }
    if (active && (step.type === 'BRANCH' || step.branches?.length)) {
      if (!['BRANCH','CONDITION'].includes(step.type)) throw new ValidationError('Only decisions can have branches.');
      let fallback = false;
      let rules = 0;
      for (const b of step.branches ?? []) {
        if (!b || (positions.get(b.nextStepId) ?? -1) <= index) throw new ValidationError('Each branch must point to a later step.');
        const c = b.condition;
        if (c === 'else' || c === 'default') {
          if (fallback) throw new ValidationError('Choose only one fallback branch.');
          fallback = true;
          continue;
        }
        if (!c || typeof c.field !== 'string' || !c.field.trim() ||
          !['eq','neq','gt','gte','lt','lte','contains','in'].includes(c.operator ?? '') ||
          c.value == null || c.value === '' || (c.operator === 'in' && !Array.isArray(c.value)) ||
          (['gt','gte','lt','lte'].includes(c.operator ?? '') && !Number.isFinite(Number(c.value)))) {
          throw new ValidationError('Check each branch field, comparison and value.');
        }
        rules++;
      }
      if (!rules) throw new ValidationError('Add a branch rule and destination.');
    }
    if (active && step.nextStepId && (positions.get(step.nextStepId) ?? -1) <= index) {
      throw new ValidationError('The next step must occur later in the journey.');
    }
    if (!['ACTION','WAIT','GOAL','EXIT','CONDITION','BRANCH','EMAIL'].includes(step.type)) {
      throw new ValidationError('Choose a supported step type.');
    }
    if (step.type === 'EMAIL' && (step.config?.to || (step.config?.toField && step.config.toField !== 'email'))) {
      throw new ValidationError('Use a verified record email or notify the owner.');
    }
    if (step.type === 'EMAIL' && active && !step.config?.body && !step.config?.template) {
      throw new ValidationError('Write an email body before activating.');
    }
    if (active && step.type === 'CONDITION' && !step.branches?.length &&
      (!String(step.config?.field ?? '').trim() || step.config?.equals == null)) {
      throw new ValidationError('A condition needs a field and comparison value.');
    }
    if (step.type === 'ACTION') {
      const action = String(step.config?.action ?? '').toLowerCase();
      if (!['notify','set_field','setfield','assign','create_task','task','http'].includes(action)) {
        throw new ValidationError('Choose a supported journey action.');
      }
      if (['set_field', 'setfield'].includes(action) && !step.config?.field) throw new ValidationError('Choose a field to edit.');
      if (action === 'http' && !step.config?.url) throw new ValidationError('Provide a webhook URL.');
    }
    if (step.nextStepId && !ids.has(step.nextStepId)) throw new ValidationError('A linked step is missing.');
  }
  if (!active) return;
  const event = (trigger as { event?: string } | null)?.event;
  const allowed = ['manual', entity + '.created'];
  if (entity === 'deal') allowed.push('deal.won','deal.lost','deal.stage_changed');
  if (entity === 'contact') allowed.push('campaign.enrolled');
  if (!event || !allowed.includes(event)) throw new ValidationError('Select an entry trigger before activating.');
  if (!steps.length) throw new ValidationError('Add a step before activating.');
}

const ENTITY_TYPES = ['lead', 'contact', 'account', 'deal'] as const;
type EntityType = (typeof ENTITY_TYPES)[number];

const JOURNEY_TOPIC = 'nexus.automation.workflows';

export interface CreateCommandJourneyInput {
  name: string;
  description?: string;
  entityType: EntityType;
  entryTrigger?: Record<string, unknown>;
  steps?: unknown[];
  exitCriteria?: Record<string, unknown> | null;
}

export type UpdateCommandJourneyInput = Partial<
  CreateCommandJourneyInput & { status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED' }
>;

export function createCommandJourneysService(prisma: WorkflowPrisma, producer: NexusProducer) {
  async function getJourneyOrThrow(tenantId: string, id: string) {
    const row = await prisma.commandJourney.findFirst({ where: { id, tenantId } });
    if (!row) throw new NotFoundError('CommandJourney', id);
    return row;
  }

  return {
    getJourneyOrThrow,

    async listJourneys(tenantId: string, page: number, limit: number) {
      const skip = (page - 1) * limit;
      const [items, total] = await Promise.all([
        prisma.commandJourney.findMany({
          where: { tenantId },
          orderBy: { updatedAt: 'desc' },
          skip,
          take: limit,
          include: { _count: { select: { enrollments: true } } },
        }),
        prisma.commandJourney.count({ where: { tenantId } }),
      ]);
      return { items, total, page, limit };
    },

    async createJourney(tenantId: string, data: CreateCommandJourneyInput) {
      if (!ENTITY_TYPES.includes(data.entityType)) {
        throw new ValidationError(`entityType must be one of ${ENTITY_TYPES.join(', ')}`);
      }
      validateJourney(data.entityType, data.entryTrigger, data.steps ?? [], false);
      return prisma.commandJourney.create({
        data: {
          tenantId,
          name: data.name,
          description: data.description,
          entityType: data.entityType,
          entryTrigger: (data.entryTrigger ?? {}) as object,
          steps: (parseSteps(data.steps) ?? []) as object,
          exitCriteria: (data.exitCriteria ?? undefined) as object | undefined,
        },
      });
    },

    async updateJourney(tenantId: string, id: string, data: UpdateCommandJourneyInput) {
      const prior = await getJourneyOrThrow(tenantId, id);
      validateJourney(data.entityType ?? prior.entityType, data.entryTrigger ?? prior.entryTrigger,
        data.steps ?? prior.steps, (data.status ?? prior.status) === 'ACTIVE');
      if (data.entityType && !ENTITY_TYPES.includes(data.entityType)) {
        throw new ValidationError(`entityType must be one of ${ENTITY_TYPES.join(', ')}`);
      }
      return prisma.commandJourney.update({
        where: { id },
        data: {
          name: data.name,
          description: data.description,
          entityType: data.entityType,
          status: data.status,
          entryTrigger: data.entryTrigger as object | undefined,
          steps: data.steps !== undefined ? (parseSteps(data.steps) as object) : undefined,
          exitCriteria: data.exitCriteria as object | undefined,
        },
      });
    },

    async activateJourney(tenantId: string, id: string) {
      const current = await getJourneyOrThrow(tenantId, id);
      validateJourney(current.entityType, current.entryTrigger, current.steps, true);
      return prisma.commandJourney.update({ where: { id }, data: { status: 'ACTIVE' } });
    },

    async archiveJourney(tenantId: string, id: string) {
      await getJourneyOrThrow(tenantId, id);
      return prisma.commandJourney.update({ where: { id }, data: { status: 'ARCHIVED' } });
    },

    async deleteJourney(tenantId: string, id: string) {
      await getJourneyOrThrow(tenantId, id);
      await prisma.commandJourney.delete({ where: { id } });
    },

    /**
     * Enroll a record into a journey. Idempotent on (tenantId, journeyId,
     * entityId): re-enrolling a record that already has an ACTIVE/terminal
     * enrollment returns the existing row (upsert). New enrollments start at the
     * first step with resumeAt=now so the scheduler advances them next tick.
     */
    async enroll(
      tenantId: string,
      journeyId: string,
      entityType: string,
      entityId: string,
      context?: Record<string, unknown>
    ) {
      const journey = await getJourneyOrThrow(tenantId, journeyId);
      if (journey.status !== 'ACTIVE' || journey.entityType !== entityType) {
        throw new ValidationError('Choose an active journey for this record type.');
      }
      validateJourney(journey.entityType, journey.entryTrigger, journey.steps, true);
      const firstStepId = parseSteps(journey.steps)[0]?.id ?? null;

      const newId = 'c' + randomBytes(12).toString('hex');
      const enrollment = await prisma.commandJourneyEnrollment.upsert({
        where: {
          tenantId_journeyId_entityId: { tenantId, journeyId, entityId },
        },
        create: {
          id: newId,
          tenantId,
          journeyId,
          entityType: entityType || journey.entityType,
          entityId,
          currentStepId: firstStepId,
          status: 'ACTIVE',
          context: { ...context, id: entityId, entityType, entityId, [entityType + 'Id']: entityId } as object,
          resumeAt: new Date(),
        },
        update: {}, // never clobber an existing enrollment
      });

      const created = enrollment.id === newId;
      if (created) await producer
        .publish(JOURNEY_TOPIC, {
          type: 'journey.enrolled',
          tenantId,
          payload: { journeyId, enrollmentId: enrollment.id, entityType, entityId },
        })
        .catch(() => undefined);

      return { ...enrollment, created };
    },

    async listEnrollments(tenantId: string, journeyId: string, page: number, limit: number) {
      const skip = (page - 1) * limit;
      const [items, total] = await Promise.all([
        prisma.commandJourneyEnrollment.findMany({
          where: { tenantId, journeyId },
          orderBy: { enteredAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.commandJourneyEnrollment.count({ where: { tenantId, journeyId } }),
      ]);
      return { items, total, page, limit };
    },

    async exitEnrollment(tenantId: string, journeyId: string, entityId: string, reason: string) {
      return prisma.commandJourneyEnrollment.updateMany({
        where: { tenantId, journeyId, entityId, status: 'ACTIVE' },
        data: { status: 'EXITED', currentStepId: null, resumeAt: null, error: reason },
      });
    },
  };
}

export type CommandJourneysService = ReturnType<typeof createCommandJourneysService>;
export { ENTITY_TYPES };
