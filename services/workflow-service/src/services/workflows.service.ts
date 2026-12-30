import { planBranches } from '../engine/branch-plan.js';
import { scheduleForGraph } from './graph-schedule.js';
import { NotFoundError, ValidationError } from '@nexus/service-utils';
import type { WorkflowPrisma } from '../prisma.js';
import type { WorkflowEdge, WorkflowNode } from '../engine/types.js';

function validateWorkflowGraph(nodes: unknown[], edges: unknown[]) {
  const nodeList = Array.isArray(nodes) ? (nodes as WorkflowNode[]) : [];
  const edgeList = Array.isArray(edges) ? (edges as WorkflowEdge[]) : [];
  planBranches(nodeList, edgeList);
  for (const node of nodeList) {
    if (node.type === 'CONDITION') {
      const outgoing = edgeList.filter((e) => e.from === node.id);
      const trueEdge = outgoing.find((e) => e.condition === 'true');
      const falseEdge = outgoing.find((e) => e.condition === 'false');
      if (outgoing.length !== 2 || !trueEdge || !falseEdge) {
        throw new ValidationError(
          `CONDITION node "${node.id}" must have exactly two outgoing edges labelled "true" and "false"`
        );
      }
    }
  }
}

export function createWorkflowsService(prisma: WorkflowPrisma) {
  // Lock the template, then allocate a snapshot and a fresh live sequence in
  // one transaction. Older rollbacks may have already used the live number.
  async function revise(
    tenantId: string, id: string, actor: string, patch: {
      name?: string; description?: string | null; trigger?: string;
      triggerConditions?: object; nodes?: object; edges?: object;
    }, restoreId?: string,
  ) {
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "WorkflowTemplate" WHERE id=${id} AND "tenantId"=${tenantId} FOR UPDATE`;
      const row = await tx.workflowTemplate.findFirst({ where: { id, tenantId } });
      if (!row) throw new NotFoundError('WorkflowTemplate', id);
      if (restoreId) {
        const target = await tx.workflowVersion.findFirst({ where: { id: restoreId, tenantId, workflowId: id } });
        if (!target) throw new NotFoundError('WorkflowVersion', restoreId);
        if (!target.trigger || !target.triggerConditions) {
          throw new ValidationError('This legacy snapshot lacks its original trigger and cannot be restored safely.');
        }
        patch = {
          name: target.name, description: target.description, trigger: target.trigger,
          triggerConditions: target.triggerConditions as object,
          nodes: target.nodes as object, edges: target.edges as object,
        };
      }
      validateWorkflowGraph((patch.nodes ?? row.nodes) as unknown[], (patch.edges ?? row.edges) as unknown[]);
      const nextRunAt = scheduleForGraph(patch.trigger ?? row.trigger, patch.triggerConditions ?? row.triggerConditions);
      const last = await tx.workflowVersion.findFirst({
        where: { tenantId, workflowId: id }, orderBy: { version: 'desc' }, select: { version: true },
      });
      const version = Math.max(row.version, (last?.version ?? 0) + 1);
      await tx.workflowVersion.create({
        data: {
          tenantId, workflowId: id, version, createdBy: actor,
          name: row.name, description: row.description, trigger: row.trigger,
          triggerConditions: row.triggerConditions as object,
          nodes: row.nodes as object, edges: row.edges as object,
        },
      });
      return tx.workflowTemplate.update({
        where: { tenantId, id }, data: {
          ...patch, version: version + 1,
          ...(patch.trigger || patch.triggerConditions ? { nextRunAt: row.isActive ? nextRunAt : null } : {}),
        },
      });
    });
  }

  return {
    async getWorkflow(tenantId: string, id: string) {
      const template = await prisma.workflowTemplate.findFirst({ where: { tenantId, id } });
      if (!template) throw new NotFoundError('WorkflowTemplate', id);
      return template;
    },

    async createWorkflow(
      tenantId: string,
      data: {
        name: string;
        description?: string;
        trigger: string;
        triggerConditions?: Record<string, unknown>;
        nodes: unknown[];
        edges: unknown[];
      }
    ) {
      validateWorkflowGraph(data.nodes, data.edges);
      scheduleForGraph(data.trigger, data.triggerConditions);
      return prisma.workflowTemplate.create({
        data: {
          tenantId,
          name: data.name,
          description: data.description,
          trigger: data.trigger,
          triggerConditions: (data.triggerConditions ?? {}) as object,
          nodes: data.nodes as object,
          edges: data.edges as object,
        },
      });
    },

    async updateWorkflow(
      tenantId: string,
      id: string,
      data: Partial<{
        name: string;
        description: string;
        trigger: string;
        triggerConditions: Record<string, unknown>;
        nodes: unknown[];
        edges: unknown[];
      }>,
      userId?: string
    ) {
      return revise(tenantId, id, userId ?? 'system', data);
    },

    async activateWorkflow(tenantId: string, id: string) {
      const row = await prisma.workflowTemplate.findFirst({ where: { id, tenantId } });
      if (!row) throw new NotFoundError('WorkflowTemplate', id);
      validateWorkflowGraph(row.nodes as unknown[], row.edges as unknown[]);
      const nextRunAt = scheduleForGraph(row.trigger, row.triggerConditions);
      return prisma.workflowTemplate.update({ where: { id, tenantId, version: row.version }, data: {
        isActive: true, nextRunAt: row.isActive && row.nextRunAt ? row.nextRunAt : nextRunAt,
      } });
    },

    async deactivateWorkflow(tenantId: string, id: string) {
      const row = await prisma.workflowTemplate.findFirst({ where: { id, tenantId } });
      if (!row) throw new NotFoundError('WorkflowTemplate', id);
      return prisma.workflowTemplate.update({ where: { id, tenantId }, data: { isActive: false, nextRunAt: null } });
    },

    async listWorkflows(tenantId: string, page: number, limit: number) {
      const p = Math.max(1, page);
      const l = Math.min(100, Math.max(1, limit));
      const skip = (p - 1) * l;
      // Callback form: on the tenant-scoped client an array of delegate calls
      // commits each element before the batch is rejected (A10).
      const [total, data] = await prisma.$transaction(async (tx) => {
        const total = await tx.workflowTemplate.count({ where: { tenantId } });
        const data = await tx.workflowTemplate.findMany({
          where: { tenantId },
          skip,
          take: l,
          orderBy: { updatedAt: 'desc' },
        });
        return [total, data] as const;
      });
      return { data, total, page: p, limit: l, totalPages: Math.max(1, Math.ceil(total / l)) };
    },

    async listVersions(tenantId: string, workflowId: string) {
      const wf = await prisma.workflowTemplate.findFirst({ where: { id: workflowId, tenantId } });
      if (!wf) throw new NotFoundError('WorkflowTemplate', workflowId);
      return prisma.workflowVersion.findMany({
        where: { workflowId, tenantId },
        orderBy: { version: 'desc' },
      });
    },

    async rollback(tenantId: string, workflowId: string, versionId: string, actor = 'system-rollback') {
      return revise(tenantId, workflowId, actor, {}, versionId);
    },
  };
}

export type WorkflowsService = ReturnType<typeof createWorkflowsService>;
