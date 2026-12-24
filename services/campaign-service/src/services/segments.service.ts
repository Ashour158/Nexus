import type { createMembersService } from './members.service.js';
import { BusinessRuleError, NotFoundError } from '@nexus/service-utils';
import type { CampaignPrisma } from '../prisma.js';
import {
  describeDefinition,
  matchesDefinition,
  validateDefinition,
  type SegmentDefinition,
  type SegmentModule,
} from '../segmentation/definition.js';
import type { SegmentFieldCatalog, SegmentRecordSource } from '../segmentation/record-source.js';

export interface SegmentInput {
  name: string;
  description?: string;
  ownerId: string;
  definition: unknown;
}

export interface SegmentsDeps {
  addMembers: ReturnType<typeof createMembersService>['add'];
  records: SegmentRecordSource;
  fields: SegmentFieldCatalog;
  now?: () => Date;
}

const SNAPSHOT_FIELDS = ['id', 'name', 'firstName', 'lastName', 'email', 'amount', 'stage', 'ownerId', 'accountId'];

function snapshotOf(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of SNAPSHOT_FIELDS) {
    if (record[key] !== undefined) out[key] = record[key];
  }
  return out;
}

/**
 * Segments: a saved query over one module, plus the membership it last resolved.
 *
 * Evaluation is the only thing that writes membership. It reads candidates from
 * the owning service, matches them here, then writes the members it matched and
 * removes the ones that no longer match, recording what it did. Reading members
 * back is a plain query, so what a campaign sends to is always what the last
 * evaluation actually found.
 */
export function createSegmentsService(prisma: CampaignPrisma, deps: SegmentsDeps) {
  const now = deps.now ?? (() => new Date());

  async function knownFields(tenantId: string, module: SegmentModule): Promise<string[]> {
    return deps.fields.fieldsFor(tenantId, module);
  }

  async function load(tenantId: string, id: string) {
    const segment = await prisma.segment.findFirst({ where: { tenantId, id, deletedAt: null } });
    if (!segment) throw new NotFoundError('Segment');
    return segment;
  }

  return {
    async list(tenantId: string, query: { module?: SegmentModule; page: number; limit: number }) {
      const where = {
        tenantId,
        deletedAt: null,
        ...(query.module ? { module: query.module.toUpperCase() as any } : {}),
      };
      const [total, items] = await Promise.all([
        prisma.segment.count({ where }),
        prisma.segment.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
      ]);
      return {
        items: items.map((s) => ({ ...s, description: describeDefinition(s.definition as unknown as SegmentDefinition) })),
        pagination: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) },
      };
    },

    async get(tenantId: string, id: string) {
      const segment = await load(tenantId, id);
      return {
        ...segment,
        description: describeDefinition(segment.definition as unknown as SegmentDefinition),
      };
    },

    async create(tenantId: string, input: SegmentInput) {
      const definition = validateDefinition(input.definition, await knownFields(tenantId, (input.definition as any)?.module));
      const created = await prisma.segment.create({
        data: {
          tenantId,
          name: input.name,
          description: input.description ?? null,
          module: definition.module.toUpperCase() as any,
          match: definition.match as any,
          definition: definition as any,
          ownerId: input.ownerId,
        },
      });
      // The stored row keeps the tenant's own description; the sentence is what
      // the API returns so a list or a form can show the query in words.
      return { ...created, description: describeDefinition(definition) };
    },

    async update(tenantId: string, id: string, input: Partial<SegmentInput>) {
      const existing = await load(tenantId, id);
      const data: Record<string, unknown> = {};
      if (input.name !== undefined) data.name = input.name;
      if (input.description !== undefined) data.description = input.description;
      if (input.definition !== undefined) {
        const definition = validateDefinition(input.definition, await knownFields(tenantId, (input.definition as any)?.module));
        data.definition = definition;
        data.module = definition.module.toUpperCase();
        data.match = definition.match;
        // A changed definition invalidates the membership resolved from the old one.
        data.lastMemberCount = 0;
        data.lastEvaluatedAt = null;
      }
      if (Object.keys(data).length === 0) return existing;
      return prisma.segment.update({ where: { id: existing.id }, data: data as any });
    },

    async softDelete(tenantId: string, id: string) {
      const existing = await load(tenantId, id);
      await prisma.segment.update({ where: { id: existing.id }, data: { deletedAt: now() } });
      return { deleted: true };
    },

    /** Count what a definition would select, without saving anything. */
    async preview(tenantId: string, rawDefinition: unknown, sampleSize = 5) {
      const definition = validateDefinition(rawDefinition, await knownFields(tenantId, (rawDefinition as any)?.module));
      const candidates = await deps.records.list(tenantId, definition.module);
      const matched = candidates.filter((record) => matchesDefinition(record, definition));
      return {
        description: describeDefinition(definition),
        candidates: candidates.length,
        matched: matched.length,
        sample: matched.slice(0, sampleSize).map(snapshotOf),
        excluded: candidates.filter(record => !matchesDefinition(record, definition)).map(record => ({
          name: [record.firstName, record.lastName].filter(Boolean).join(' ') || record.name || 'Unnamed record',
          reason: !String(record.email ?? '').trim() && definition.conditions.some(c => c.field === 'email')
            ? 'No email address' : record.doNotEmail || record.doNotContact ? 'Opted out'
            : definition.conditions.some(c => c.field === 'gdprConsent') && !record.gdprConsent
              ? 'Consent not recorded' : 'Does not match conditions',
        })),
      };
    },

    async evaluate(tenantId: string, id: string) {
      const segment = await load(tenantId, id);
      const definition = segment.definition as unknown as SegmentDefinition;
      const startedAt = now();
      const evaluation = await prisma.segmentEvaluation.create({
        data: {
          tenantId,
          segmentId: segment.id,
          status: 'RUNNING',
          startedAt,
        },
      });

      try {
        const candidates = await deps.records.list(tenantId, definition.module);
        const matched = candidates.filter((record) => matchesDefinition(record, definition));
        const matchedIds = matched.map((record) => String(record.id));

        const existing = await prisma.segmentMember.findMany({
          where: { tenantId, segmentId: segment.id },
          select: { id: true, entityId: true },
        });
        const visible = new Set(candidates.map(record => String(record.id)));
        if (existing.some(member => !visible.has(member.entityId))) {
          throw new BusinessRuleError('Membership was preserved. Ask an administrator with access to the entire audience to evaluate this segment.');
        }
        const existingIds = new Set(existing.map((m) => m.entityId));

        let added = 0;
        for (const record of matched) {
          const entityId = String(record.id);
          if (existingIds.has(entityId)) {
            await prisma.segmentMember.update({
              where: { tenantId_segmentId_entityId: { tenantId, segmentId: segment.id, entityId } },
              data: { lastSeenAt: now(), snapshot: snapshotOf(record) as any },
            });
          } else {
            await prisma.segmentMember.create({
              data: {
                tenantId,
                segmentId: segment.id,
                entityId,
                module: definition.module.toUpperCase() as any,
                snapshot: snapshotOf(record) as any,
              },
            });
            added += 1;
          }
        }

        const stale = existing.filter((m) => !matchedIds.includes(m.entityId)).map((m) => m.id);
        let removed = 0;
        if (stale.length > 0) {
          const result = await prisma.segmentMember.deleteMany({ where: { tenantId, segmentId: segment.id, id: { in: stale } } });
          removed = result.count;
        }

        const finishedAt = now();
        await prisma.segment.update({
          where: { id: segment.id },
          data: { lastEvaluatedAt: finishedAt, lastMemberCount: matched.length, status: 'ACTIVE' as any },
        });
        await prisma.segmentEvaluation.update({
          where: { id: evaluation.id },
          data: {
            status: 'SUCCESS',
            candidates: candidates.length,
            matched: matched.length,
            added,
            removed,
            finishedAt,
            durationMs: finishedAt.getTime() - startedAt.getTime(),
          },
        });

        return {
          evaluationId: evaluation.id,
          candidates: candidates.length,
          matched: matched.length,
          added,
          removed,
          description: describeDefinition(definition),
        };
      } catch (error) {
        const finishedAt = now();
        await prisma.segmentEvaluation.update({
          where: { id: evaluation.id },
          data: {
            status: 'FAILED',
            error: error instanceof Error ? error.message : String(error),
            finishedAt,
            durationMs: finishedAt.getTime() - startedAt.getTime(),
          },
        });
        throw error;
      }
    },

    async members(tenantId: string, id: string, page: number, limit: number) {
      const segment = await load(tenantId, id);
      const module = (segment.definition as unknown as SegmentDefinition).module;
      const visible = new Map((await deps.records.list(tenantId, module, true)).map(row => [String(row.id), row]));
      const where = { tenantId, segmentId: id, entityId: { in: [...visible.keys()] } };
      const [total, items] = await Promise.all([
        prisma.segmentMember.count({ where }),
        prisma.segmentMember.findMany({ where, orderBy: { addedAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
      ]);
      return { items: items.filter(row => visible.has(row.entityId)).map(row => ({
        ...row, snapshot: snapshotOf(visible.get(row.entityId)!),
      })), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
    },

    async evaluations(tenantId: string, id: string, limit: number) {
      await load(tenantId, id);
      return prisma.segmentEvaluation.findMany({
        where: { tenantId, segmentId: id },
        orderBy: { startedAt: 'desc' },
        take: limit,
      });
    },

    /**
     * Push the segment's current members into a campaign.
     *
     * This is the only link between a segment and a send: the campaign gets the
     * members the last evaluation actually stored, and the campaign's own
     * composite uniqueness keeps a person from being added twice.
     */
    async attachToCampaign(tenantId: string, campaignId: string, segmentId: string) {
      const campaign = await prisma.campaign.findFirst({ where: { tenantId, id: campaignId, deletedAt: null } });
      if (!campaign) throw new NotFoundError('Campaign');
      await load(tenantId, segmentId);
      const members = await prisma.segmentMember.findMany({ where: { tenantId, segmentId } });
      if (members.length === 0) {
        throw new BusinessRuleError('This segment has no members yet. Evaluate it before attaching it to a campaign.');
      }
      const module = members[0].module;
      if (module !== 'CONTACT' && module !== 'LEAD') {
        throw new BusinessRuleError(
          `A campaign audience must be a contact or lead segment; this segment selects ${String(module).toLowerCase()} records.`
        );
      }
      const visible = new Map((await deps.records.list(tenantId, module === 'CONTACT' ? 'contact' : 'lead'))
        .map(row => [String(row.id), row]));
      if (members.some(member => !visible.has(member.entityId))) {
        throw new BusinessRuleError('Some members are unavailable. Review the segment before attaching it.');
      }
      const rows = members.map((m) => {
        const current = visible.get(m.entityId);
        const email = typeof current?.email === 'string' ? current.email : '';
        return { tenantId, campaignId, entityType: module, entityId: m.entityId, email };
      });
      const withEmail = rows.filter((r) => r.email.length > 0);
      const skippedNoEmail = rows.length - withEmail.length;
      const result = await deps.addMembers(tenantId, campaignId, withEmail);
      if ('error' in result) throw new BusinessRuleError('Choose an editable campaign.');
      return { attached: result.added, alreadyPresent: withEmail.length - result.added, skippedNoEmail, segmentSize: members.length };
    },
  };
}
