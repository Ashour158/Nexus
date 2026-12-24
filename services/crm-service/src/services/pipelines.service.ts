import { BusinessRuleError, ConflictError, NotFoundError } from '@nexus/service-utils';
import { regulated } from '../lib/regulated-review.js';
import type {
  CreatePipelineInput,
  CreateStageInput,
  UpdatePipelineInput,
  UpdateStageInput,
} from '@nexus/validation';
import { Prisma } from '../../../../node_modules/.prisma/crm-client/index.js';
import type {
  Pipeline,
  Stage,
} from '../../../../node_modules/.prisma/crm-client/index.js';
import { invalidateListCache } from '../lib/read-cache.js';
import type { CrmPrisma } from '../prisma.js';

export type PipelineWithStages = Prisma.PipelineGetPayload<{
  include: { stages: true; _count: { select: { deals: true } } };
}>;

function orderedStages(stages: Stage[]): Stage[] {
  return [...stages].sort((a, b) => a.order - b.order);
}

export function createPipelinesService(prisma: CrmPrisma) {
  async function loadPipelineOrThrow(tenantId: string, id: string): Promise<Pipeline> {
    const row = await prisma.pipeline.findFirst({ where: { id, tenantId } });
    if (!row) throw new NotFoundError('Pipeline', id);
    return row;
  }

  async function loadPipelineWithStagesOrThrow(
    tenantId: string,
    id: string
  ): Promise<PipelineWithStages> {
    const row = await prisma.pipeline.findFirst({
      where: { id, tenantId },
      include: {
        stages: true,
        _count: { select: { deals: true } },
      },
    });
    if (!row) throw new NotFoundError('Pipeline', id);
    row.stages = orderedStages(row.stages).map((s) => ({ ...s, position: s.order }));
    return row as PipelineWithStages;
  }

  return {
    async listPipelines(tenantId: string): Promise<PipelineWithStages[]> {
      const rows = await prisma.pipeline.findMany({
        where: { tenantId, isActive: true },
        include: {
          stages: true,
          _count: { select: { deals: true } },
        },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      });
      return rows.map((p) => ({
        ...p,
        stages: orderedStages(p.stages).map((s) => ({ ...s, position: s.order })),
      }));
    },

    async getPipelineById(tenantId: string, id: string): Promise<PipelineWithStages> {
      return loadPipelineWithStagesOrThrow(tenantId, id);
    },

    async createPipeline(
      tenantId: string,
      data: CreatePipelineInput
    ): Promise<PipelineWithStages> {
      const existing = await prisma.pipeline.findFirst({
        where: { tenantId, name: data.name },
      });
      if (existing) throw new ConflictError('Pipeline', 'name');

      const created = await prisma.$transaction(async (tx) => {
        if (data.isDefault) {
          await tx.pipeline.updateMany({
            where: { tenantId, isDefault: true },
            data: { isDefault: false },
          });
        }
        return tx.pipeline.create({
          data: {
            tenantId,
            name: data.name,
            type: regulated(data) ? 'regulated' : data.type ?? 'sales',
            description: data.description,
            ownedBy: data.ownedBy,
            currency: data.currency,
            isDefault: data.isDefault,
            isActive: data.isActive,
            stages: {
              create: data.stages.map((s, idx) => ({
                tenantId,
                name: s.name,
                order: s.order ?? s.position ?? idx,
                probability: s.probability,
                rottenDays: s.rottenDays,
                requiredFields: s.requiredFields as Prisma.InputJsonValue,
                color: s.color,
                isWon: s.isWon ?? false,
                isLost: s.isLost ?? false,
              })),
            },
          },
          include: {
            stages: true,
            _count: { select: { deals: true } },
          },
        });
      });
      created.stages = orderedStages(created.stages).map((s) => ({
        ...s,
        position: s.order,
      }));
      return created;
    },

    async updatePipeline(
      tenantId: string,
      id: string,
      data: UpdatePipelineInput
    ): Promise<Pipeline> {
      const current = await loadPipelineOrThrow(tenantId, id);
      return prisma.$transaction(async (tx) => {
        if (data.isDefault) {
          await tx.pipeline.updateMany({
            where: { tenantId, isDefault: true, NOT: { id } },
            data: { isDefault: false },
          });
        }
        const update: Prisma.PipelineUpdateInput = {};
        if (data.name !== undefined) update.name = data.name;
        if (regulated(current) || regulated(data)) update.type = 'regulated';
        else if (data.type !== undefined) update.type = data.type;
        if (data.description !== undefined) update.description = data.description;
        if (data.ownedBy !== undefined) update.ownedBy = data.ownedBy;
        if (data.currency !== undefined) update.currency = data.currency;
        if (data.isDefault !== undefined) update.isDefault = data.isDefault;
        if (data.isActive !== undefined) update.isActive = data.isActive;
        return tx.pipeline.update({ where: { id }, data: update });
      });
    },

    async deletePipeline(tenantId: string, id: string): Promise<void> {
      const pipeline = await loadPipelineOrThrow(tenantId, id);
      if (pipeline.isDefault) {
        throw new BusinessRuleError('Cannot delete the default pipeline');
      }
      const openDeals = await prisma.deal.count({
        where: { pipelineId: id, tenantId, status: 'OPEN' },
      });
      if (openDeals > 0) {
        throw new BusinessRuleError('Cannot delete pipeline with open deals');
      }
      await prisma.pipeline.update({ where: { id } as any, data: { deletedAt: new Date() } as any });
    },

    async restorePipeline(tenantId: string, id: string): Promise<Pipeline> {
      const result = await prisma.pipeline.updateMany({
        where: { id, tenantId, deletedAt: { not: null } } as any,
        data: { deletedAt: null } as any,
      });
      if (result.count === 0) throw new NotFoundError('Pipeline', id);
      return prisma.pipeline.findFirstOrThrow({ where: { id, tenantId } });
    },

    // ─── Stages ────────────────────────────────────────────────────────────

    async listStages(tenantId: string, pipelineId: string): Promise<Stage[]> {
      await loadPipelineOrThrow(tenantId, pipelineId);
      const rows = await prisma.stage.findMany({
        where: { pipelineId, tenantId },
      });
      return orderedStages(rows);
    },

    async saveStages(tenantId: string, pipelineId: string, rows: Array<{
      id?: string; name: string; probability: number; rottenDays: number; isWon: boolean; isLost: boolean;
    }>) {
      if (new Set(rows.map(r => r.name.trim().toLowerCase())).size !== rows.length ||
          rows.some(r => !r.name.trim() || (r.isWon && r.isLost))) {
        throw new BusinessRuleError('Use a different non-empty name and a single outcome for each stage');
      }
      const stages = await prisma.$transaction(async tx => {
        const pipeline = await tx.pipeline.findFirst({ where: { id: pipelineId, tenantId, deletedAt: null } });
        if (!pipeline) throw new NotFoundError('Pipeline', pipelineId);
        const current = await tx.stage.findMany({
          where: { tenantId, pipelineId, deletedAt: null }, select: { id: true },
        });
        const ids = new Set(rows.flatMap(row => row.id ? [row.id] : []));
        if (current.length !== rows.filter(r => r.id).length || current.some(r => !ids.has(r.id))) {
          throw new BusinessRuleError('The stage list changed. Reload before saving.');
        }
        const saved: Stage[] = [];
        for (const [index, {id, ...row}] of rows.entries()) {
          const data = { ...row, order: index + 1, probability: row.isWon ? 100 : row.isLost ? 0 : row.probability };
          saved.push(id
            ? await tx.stage.update({ where: { id, tenantId, pipelineId, deletedAt: null }, data })
            : await tx.stage.create({ data: { ...data, tenantId, pipelineId, requiredFields: [], color: '#6B7280' } }));
        }
        return saved;
      });
      await invalidateListCache('deal', tenantId);
      return stages;
    },

    async createStage(
      tenantId: string,
      pipelineId: string,
      data: CreateStageInput
    ): Promise<Stage> {
      await loadPipelineOrThrow(tenantId, pipelineId);
      const conflict = await prisma.stage.findFirst({
        where: { pipelineId, name: data.name },
      });
      if (conflict) throw new ConflictError('Stage', 'name');

      const resolvedOrder =
        data.order ?? (data as { position?: number }).position ?? 0;
      return prisma.stage.create({
        data: {
          tenantId,
          pipelineId,
          name: data.name,
          order: resolvedOrder,
          probability: data.probability,
          rottenDays: data.rottenDays,
          requiredFields: data.requiredFields as Prisma.InputJsonValue,
          color: data.color,
          isWon: data.isWon ?? false,
          isLost: data.isLost ?? false,
        },
      });
    },

    async updateStage(
      tenantId: string,
      pipelineId: string,
      stageId: string,
      data: UpdateStageInput
    ): Promise<Stage> {
      await loadPipelineOrThrow(tenantId, pipelineId);
      const stage = await prisma.stage.findFirst({
        where: { id: stageId, pipelineId, tenantId },
      });
      if (!stage) throw new NotFoundError('Stage', stageId);

      const update: Prisma.StageUpdateInput = {};
      if (data.name !== undefined) update.name = data.name;
      if (data.order !== undefined) update.order = data.order;
      const posOnly = data as { position?: number };
      if (posOnly.position !== undefined) update.order = posOnly.position;
      if (data.probability !== undefined) update.probability = data.probability;
      if (data.rottenDays !== undefined) update.rottenDays = data.rottenDays;
      if (data.requiredFields !== undefined) {
        update.requiredFields = data.requiredFields as Prisma.InputJsonValue;
      }
      if (data.color !== undefined) update.color = data.color;
      if (data.isWon !== undefined) update.isWon = data.isWon;
      if (data.isLost !== undefined) update.isLost = data.isLost;
      // crm_stage_forecast_delta updates deal versions and queues deal.updated atomically.
      const updated = await prisma.stage.update({ where: { id: stageId, tenantId, pipelineId }, data: update });
      if (data.probability !== undefined) await invalidateListCache('deal', tenantId);
      return updated;
    },

    async deleteStage(
      tenantId: string,
      pipelineId: string,
      stageId: string
    ): Promise<void> {
      await loadPipelineOrThrow(tenantId, pipelineId);
      const openDeals = await prisma.deal.count({
        where: { stageId, tenantId, status: 'OPEN' },
      });
      if (openDeals > 0) {
        throw new BusinessRuleError('Cannot delete stage with open deals');
      }
      await prisma.stage.update({ where: { id: stageId } as any, data: { deletedAt: new Date() } as any });
    },

    async restoreStage(tenantId: string, pipelineId: string, stageId: string): Promise<Stage> {
      await loadPipelineOrThrow(tenantId, pipelineId);
      const result = await prisma.stage.updateMany({
        where: { id: stageId, tenantId, deletedAt: { not: null } } as any,
        data: { deletedAt: null } as any,
      });
      if (result.count === 0) throw new NotFoundError('Stage', stageId);
      return prisma.stage.findFirstOrThrow({ where: { id: stageId, tenantId } });
    },
  };
}

export type PipelinesService = ReturnType<typeof createPipelinesService>;
