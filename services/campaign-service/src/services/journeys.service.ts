import { BusinessRuleError, NotFoundError } from '@nexus/service-utils';
import type { CampaignPrisma } from '../prisma.js';
import type { JourneyEnginePort } from '../journeys/engine-port.js';

export interface JourneyInput {
  name: string;
  description?: string;
  campaignId: string;
  workflowJourneyId: string;
  segmentId?: string;
}

export interface JourneysDeps {
  engine: JourneyEnginePort;
  contacts?: (tenantId: string) => Promise<Array<Record<string, unknown>>>;
  eligible?: (tenantId: string, contactId: string) => Promise<boolean>;
  now?: () => Date;
}

/**
 * Marketing journeys: an audience, a campaign, and a journey in the workflow
 * engine that does the stepping.
 *
 * Launching reads the segment's current membership, hands each person to the
 * engine, and records locally what the engine returned. Nothing here executes a
 * step; nothing here invents a member the segment did not select.
 */
export function createJourneysService(prisma: CampaignPrisma, deps: JourneysDeps) {
  const now = deps.now ?? (() => new Date());

  async function load(tenantId: string, id: string) {
    const journey = await prisma.marketingJourney.findFirst({ where: { tenantId, id } });
    if (!journey) throw new NotFoundError('Journey');
    return journey;
  }

  return {
    async list(tenantId: string, page: number, limit: number) {
      const where = { tenantId };
      const [total, items] = await Promise.all([
        prisma.marketingJourney.count({ where }),
        prisma.marketingJourney.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
      ]);
      return { items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
    },

    async get(tenantId: string, id: string) {
      return load(tenantId, id);
    },

    async create(tenantId: string, input: JourneyInput) {
      const campaign = await prisma.campaign.findFirst({
        where: { tenantId, id: input.campaignId, deletedAt: null },
      });
      if (!campaign) throw new BusinessRuleError('That campaign does not exist in this tenant');
      if (!input.workflowJourneyId) {
        throw new BusinessRuleError('A journey needs the id of the workflow journey that runs its steps');
      }
      if (input.segmentId) {
        const segment = await prisma.segment.findFirst({ where: { tenantId, id: input.segmentId, deletedAt: null } });
        if (!segment) throw new BusinessRuleError('That segment does not exist in this tenant');
      }
      return prisma.marketingJourney.create({
        data: {
          tenantId,
          name: input.name,
          description: input.description ?? null,
          campaignId: input.campaignId,
          workflowJourneyId: input.workflowJourneyId,
          segmentId: input.segmentId ?? null,
        },
      });
    },

    /**
     * Enroll the segment's current members into the workflow journey.
     *
     * The audience comes from the segment's stored membership, so a launch sends
     * exactly the people the last evaluation found. A person the engine refuses
     * is recorded with the reason and does not stop the rest.
     */
    async launch(tenantId: string, id: string, evaluatedAt?: string) {
      const journey = await load(tenantId, id);
      if (!journey.segmentId) {
        throw new BusinessRuleError('Attach a segment to this journey before launching it');
      }
      const segment = await prisma.segment.findFirst({
        where: { tenantId, id: journey.segmentId, deletedAt: null },
      });
      if (!segment) throw new BusinessRuleError('The segment attached to this journey no longer exists');

      if (segment.module !== 'CONTACT') throw new BusinessRuleError('Choose a contact segment for a workflow journey');
      if (journey.status === 'ARCHIVED' || journey.status === 'PAUSED') throw new BusinessRuleError('Resume this journey before launching it');
      const members = await prisma.segmentMember.findMany({ where: { tenantId, segmentId: journey.segmentId } });
      if (members.length === 0) {
        throw new BusinessRuleError('The segment has no members yet. Evaluate the segment before launching the journey.');
      }

      if (segment.status !== 'ACTIVE' || !segment.lastEvaluatedAt || segment.lastMemberCount !== members.length ||
          members.some(row => row.module !== segment.module) ||
          (evaluatedAt && new Date(evaluatedAt).getTime() !== segment.lastEvaluatedAt.getTime())) {
        throw new BusinessRuleError('The audience is no longer current. Evaluate the segment and review its members before launching.');
      }
      // Check the published revision after each remote permission check.
      // An edit stops all remaining deliveries. A retry is deduplicated by the engine.
      const requireCurrentAudience = async () => {
        const current = await prisma.segment.findFirst({
          where: { tenantId, id: segment.id, updatedAt: segment.updatedAt, status: 'ACTIVE',
            deletedAt: null, lastEvaluatedAt: segment.lastEvaluatedAt, lastMemberCount: members.length },
          select: { id: true },
        });
        if (!current) throw new BusinessRuleError('The audience changed during launch. Review enrollments and evaluate the segment again.');
      };

      let enrolled = 0;
      let failed = 0;
      let unchanged = 0;
      const prior = await prisma.marketingJourneyEnrollment.findMany({ where: { tenantId, journeyId: id } });
      const previous = new Map(prior.map(row => [row.entityId, row]));
      for (const member of members) {
        let checkingRevision = false;
        try {
          if (deps.eligible && !(await deps.eligible(tenantId, member.entityId))) {
            throw new BusinessRuleError('No verified email permission for this audience member.');
          }
          checkingRevision = true;
          await requireCurrentAudience();
          checkingRevision = false;
          const { enrollmentId, created, status } = await deps.engine.enroll(tenantId, journey.workflowJourneyId, member.entityId, {
            campaignId: journey.campaignId,
            journeyId: journey.id,
            segmentId: journey.segmentId,
          });
          const last = previous.get(member.entityId);
          const existing = created === false || last?.enrollmentId === enrollmentId;
          const current = status || (existing && last ? last.status : 'ACTIVE');
          await prisma.marketingJourneyEnrollment.upsert({
            where: { tenantId_journeyId_entityId: { tenantId, journeyId: journey.id, entityId: member.entityId } },
            create: {
              tenantId,
              journeyId: journey.id,
              entityId: member.entityId,
              enrollmentId,
              status: current,
            },
            update: { enrollmentId, status: current, error: null },
          });
          if (existing) unchanged += 1;
          else enrolled += 1;
        } catch (error) {
          if (checkingRevision) throw error;
          failed += 1;
          await prisma.marketingJourneyEnrollment.upsert({
            where: { tenantId_journeyId_entityId: { tenantId, journeyId: journey.id, entityId: member.entityId } },
            create: {
              tenantId,
              journeyId: journey.id,
              entityId: member.entityId,
              status: 'FAILED',
              error: error instanceof Error ? error.message : String(error),
            },
            update: { enrollmentId: null, status: 'FAILED', error: error instanceof Error ? error.message : String(error) },
          });
        }
      }

      await prisma.marketingJourney.update({
        where: { id: journey.id },
        data: {
          status: 'ACTIVE' as any,
          lastLaunchedAt: now(),
          enrolledCount: members.length - failed,
        },
      });

      return { enrolled, failed, audience: members.length, ...(unchanged ? { unchanged } : {}) };
    },

    async enrollments(tenantId: string, id: string, page: number, limit: number) {
      await load(tenantId, id);
      const where = { tenantId, journeyId: id };
      const [total, items] = await Promise.all([
        prisma.marketingJourneyEnrollment.count({ where }),
        prisma.marketingJourneyEnrollment.findMany({
          where,
          orderBy: { enrolledAt: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
      ]);
      const contacts = items.length && deps.contacts ? await deps.contacts(tenantId) : [];
      const names = new Map(contacts.map(row => [String(row.id), [row.firstName,row.lastName].filter(Boolean).join(' ')]));
      return { items: items.map(row => ({ ...row, contactName: names.get(row.entityId) || null })),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
    },

    /**
     * Pull the engine's current state for this journey's enrollments, so the
     * screen shows where people actually are rather than where they started.
     */
    async refresh(tenantId: string, id: string) {
      const journey = await load(tenantId, id);
      const local = await prisma.marketingJourneyEnrollment.findMany({ where: { tenantId, journeyId: id } });
      if (local.length === 0) return { updated: 0, total: 0 };

      const remote = await deps.engine.listEnrollments(tenantId, journey.workflowJourneyId, 1, 100);
      const byEntity = new Map(remote.items.map((item) => [item.entityId, item]));

      for (let page = 2; (page - 1) * 100 < remote.total; page++) {
        const next = await deps.engine.listEnrollments(tenantId, journey.workflowJourneyId, page, 100);
        if (!next.items.length) break;
        for (const item of next.items) byEntity.set(item.entityId, item);
      }
      let updated = 0;
      for (const row of local) {
        // Refusals refer to a new attempt, never the earlier engine execution.
        if (row.status === 'FAILED' || !row.enrollmentId) continue;
        const match = byEntity.get(journey.workflowJourneyId.startsWith('cmd:') ? row.enrollmentId ?? '' : row.entityId);
        if (!match || match.id !== row.enrollmentId) continue;
        if (match.status === row.status && !match.error) continue;
        const changed = await prisma.marketingJourneyEnrollment.updateMany({
          where: { tenantId, id: row.id, status: row.status, enrollmentId: row.enrollmentId },
          data: { status: match.status, error: match.error ?? null, enrollmentId: match.id || row.enrollmentId },
        });
        updated += changed.count;
      }
      return { updated, total: local.length, engineTotal: remote.total };
    },

    async setStatus(tenantId: string, id: string, status: 'PAUSED' | 'ACTIVE' | 'ARCHIVED') {
      const journey = await load(tenantId, id);
      return prisma.marketingJourney.update({ where: { id: journey.id }, data: { status: status as any } });
    },
  };
}
