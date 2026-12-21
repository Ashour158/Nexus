import { applyPriority, priorityEnabled, proposePriority } from '../services/task-priority.js';
import { usageGuard } from '@nexus/service-utils';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import {
  PERMISSIONS,
  BusinessRuleError,
  NotFoundError,
  ValidationError,
  requirePermission,
} from '@nexus/service-utils';
import { Prisma } from '../../../../node_modules/.prisma/chatbot-client/index.js';
import type { ChatbotPrisma } from '../prisma.js';
import { AGENT_CATALOG, runGroundedAgent, type GroundedAgentId } from '../agents/grounded-agents.js';
import { redactPii } from '../agents/pii-redaction.js';
import { policySchema as UpdatePolicySchema, eligibleReviewer, checkBounds } from '../lib/advisory.js';

const AgentIdSchema = z.enum([
  'whatsapp-quote-agent',
  'followup-agent',
  'data-hygiene-agent',
]);

const RunAgentSchema = z.object({
  input: z.record(z.string(), z.unknown()).default({}),
});

const PiiPreviewSchema = z.object({
  text: z.string().min(1).max(10_000),
});

async function resolvePolicy(
  prisma: ChatbotPrisma,
  tenantId: string,
  agentId: GroundedAgentId
) {
  const row = await prisma.agentAutonomyPolicy.findFirst({
    where: { tenantId, agentId },
  });
  if (!row) {
    return {
      agentId,
      autonomyLevel: 'PROPOSE_APPROVE',
      currency: null, reviewerId: null,
      vpcOnlyAi: true,
      piiRedaction: true,
      maxAutoAmount: null,
      allowedActions: [],
    };
  }
  return {
    agentId: row.agentId,
    autonomyLevel: row.autonomyLevel,
    reviewerId: row.reviewerId, currency: row.currency,
    vpcOnlyAi: row.vpcOnlyAi,
    piiRedaction: row.piiRedaction,
    maxAutoAmount: row.maxAutoAmount !== null ? row.maxAutoAmount.toString() : null,
    allowedActions: row.allowedActions,
  };
}

/**
 * Sovereign Grounded AI Agent Routes (v2.0 Day 6).
 * Mounted under `/api/v1/ai/agents/*` (authorized under `'ai'` in route-authz-coverage).
 */
export async function registerAgentsRoutes(
  app: FastifyInstance,
  prisma: ChatbotPrisma
): Promise<void> {
  await app.register(
    async (r) => {
      r.get(
        '/ai/agents/catalog',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (_request, reply) => {
          return reply.send({
            success: true,
            data: {
              taskPriorityEnabled: priorityEnabled(),
              globalVpcOnlyAi: process.env.VPC_ONLY_AI === 'true',
              vpcLlmConfigured: Boolean(process.env.VPC_LLM_BASE_URL),
              agents: AGENT_CATALOG.map(a => ({ ...a, description: a.description.replace(' with reversible snapshots', '') })),
            },
          });
        }
      );

      r.get(
        '/ai/agents/policies',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const rows = await prisma.agentAutonomyPolicy.findMany({
            where: { tenantId: jwt.tenantId },
            orderBy: { agentId: 'asc' },
          });
          const byAgent = new Map(rows.map((row) => [row.agentId, row]));
          const merged = AGENT_CATALOG.map((agent) => {
            const existing = byAgent.get(agent.id);
            return existing
              ? {
                  ...existing,
                  maxAutoAmount:
                    existing.maxAutoAmount !== null ? existing.maxAutoAmount.toString() : null,
                }
              : {
                  id: null,
                  tenantId: jwt.tenantId,
                  agentId: agent.id,
                  autonomyLevel: 'PROPOSE_APPROVE' as const,
                  vpcOnlyAi: true,
                  piiRedaction: true,
                  maxAutoAmount: null,
                  allowedActions: [] as string[],
                };
          });
          return reply.send({ success: true, data: merged });
        }
      );

      r.put(
        '/ai/agents/policies/:agentId',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const agentParsed = AgentIdSchema.safeParse(
            (request.params as { agentId?: string }).agentId
          );
          if (!agentParsed.success) {
            throw new ValidationError('Unknown agentId', agentParsed.error.flatten());
          }
          const bodyParsed = UpdatePolicySchema.safeParse(request.body);
          if (!bodyParsed.success) {
            throw new ValidationError('Invalid autonomy policy', bodyParsed.error.flatten());
          }
          const d = bodyParsed.data;
          if (d.autonomyLevel === 'AUTO_BOUNDED') {
            const action = AGENT_CATALOG.find(a => a.id === agentParsed.data)?.defaultActionType;
            if (!action || !d.allowedActions.includes(action) || !d.reviewerId ||
              !await eligibleReviewer(jwt.tenantId, d.reviewerId, request.headers.authorization)) {
              throw new BusinessRuleError('Choose the agent action and an active workspace reviewer with settings update access.');
            }
          }
          const saved = await prisma.agentAutonomyPolicy.upsert({
            where: {
              tenantId_agentId: { tenantId: jwt.tenantId, agentId: agentParsed.data },
            },
            create: {
              tenantId: jwt.tenantId,
              agentId: agentParsed.data,
              autonomyLevel: d.autonomyLevel,
              vpcOnlyAi: d.vpcOnlyAi,
              piiRedaction: d.piiRedaction,
              maxAutoAmount: d.maxAutoAmount ?? null,
              allowedActions: d.allowedActions,
              currency: d.currency ?? null,
              reviewerId: d.reviewerId ?? null,
              updatedBy: jwt.sub,
            },
            update: {
              autonomyLevel: d.autonomyLevel,
              vpcOnlyAi: d.vpcOnlyAi,
              piiRedaction: d.piiRedaction,
              maxAutoAmount: d.maxAutoAmount ?? null,
              allowedActions: d.allowedActions,
              currency: d.currency ?? null,
              reviewerId: d.reviewerId ?? null,
              updatedBy: jwt.sub,
            },
          });
          return reply.send({ success: true, data: saved });
        }
      );

      r.post(
        '/ai/agents/:agentId/run',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const agentParsed = AgentIdSchema.safeParse(
            (request.params as { agentId?: string }).agentId
          );
          if (!agentParsed.success) {
            throw new ValidationError('Unknown agentId', agentParsed.error.flatten());
          }
          const bodyParsed = RunAgentSchema.safeParse(request.body ?? {});
          if (!bodyParsed.success) {
            throw new ValidationError('Invalid agent run payload', bodyParsed.error.flatten());
          }

          const policy = await resolvePolicy(prisma, jwt.tenantId, agentParsed.data);
          await usageGuard.check(jwt.tenantId, 'ai_agent_runs', randomUUID());
          const result = await runGroundedAgent({
            agentId: agentParsed.data,
            input: bodyParsed.data.input,
            // The protected generator can only create a proposal. Its status
            // is never evidence that a CRM or Finance mutation took place.
            policy: { ...policy, autonomyLevel: 'DRAFT_ONLY', maxAutoAmount: null },
          });

          const input = bodyParsed.data.input;
          const estimate = result.actionType === 'QUOTE_DRAFT_CREATE'
            ? (Array.isArray(input.items) && input.items.length && input.items.every(i => i?.unitPrice != null && i?.quantity != null)
              ? result.proposedPayload.total : null)
            : result.actionType === 'FOLLOWUP_TASK_CREATE' ? input.amount : null;
          const bounds = policy.autonomyLevel === 'AUTO_BOUNDED'
            ? checkBounds(policy, result.actionType, input.currency, estimate) + ' ' : '';
          const logged = await prisma.agentActionLog.create({
            data: {
              tenantId: jwt.tenantId,
              agentId: result.agentId,
              actionType: result.actionType,
              targetEntity: result.targetEntity,
              targetId: result.targetId ?? null,
              status: 'PROPOSED',
              summary: result.summary,
              reasoning: bounds + result.reasoning,
              beforeSnapshot: result.beforeSnapshot
                ? (result.beforeSnapshot as Prisma.InputJsonValue)
                : Prisma.JsonNull,
              afterSnapshot: result.afterSnapshot as Prisma.InputJsonValue,
              proposedPayload: result.proposedPayload as Prisma.InputJsonValue,
              requestedBy: jwt.sub,
              modelUsed: result.modelUsed,
              vpcEnforced: result.vpcEnforced,
              piiRedactedCount: result.piiRedactedCount,
            },
          });

          return reply.code(201).send({ success: true, data: logged });
        }
      );

      r.get(
        '/ai/agents/actions',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const q = request.query as { status?: string; agentId?: string };
          const rows = await prisma.agentActionLog.findMany({
            where: {
              tenantId: jwt.tenantId,
              ...(q.status ? { status: q.status as never } : {}),
              ...(q.agentId ? { agentId: q.agentId } : {}),
            },
            orderBy: { createdAt: 'desc' },
            take: 100,
          });
          return reply.send({ success: true, data: rows });
        }
      );

      r.post(
        '/ai/agents/actions/:id/approve',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = request.params as { id: string };
          const action = await prisma.agentActionLog.findFirst({
            where: { id, tenantId: jwt.tenantId },
          });
          if (!action) throw new NotFoundError('AgentActionLog', id);
          if (action.status !== 'PROPOSED') {
            throw new BusinessRuleError(
              `Cannot approve action in status ${action.status} — only PROPOSED actions can be approved`
            );
          }
          const policy = await resolvePolicy(prisma, jwt.tenantId, AgentIdSchema.parse(action.agentId));
          if (action.actionType === 'OVERDUE_TASK_PRIORITY' &&
            (policy.autonomyLevel !== 'PROPOSE_APPROVE' || (policy.reviewerId && policy.reviewerId !== jwt.sub))) {
            throw new BusinessRuleError('Priority changes require the manual review policy and its designated reviewer.');
          }
          if (policy.autonomyLevel === 'DRAFT_ONLY') throw new BusinessRuleError('Draft-only policies do not support approval.');
          if (action.requestedBy === jwt.sub ||
              (policy.autonomyLevel === 'AUTO_BOUNDED' && (policy.reviewerId !== jwt.sub ||
                !await eligibleReviewer(jwt.tenantId, jwt.sub, request.headers.authorization)))) {
            throw new BusinessRuleError('An independent eligible reviewer must decide.');
          }
          const updated = await prisma.agentActionLog.update({
            where: { id, tenantId: jwt.tenantId, status: 'PROPOSED' },
            data: {
              status: 'APPROVED',
              approvedBy: jwt.sub,
              approvedAt: new Date(),
            },
          });
          return reply.send({ success: true, data: updated });
        }
      );

      r.post(
        '/ai/agents/actions/:id/reject',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = request.params as { id: string };
          const action = await prisma.agentActionLog.findFirst({
            where: { id, tenantId: jwt.tenantId },
          });
          if (!action) throw new NotFoundError('AgentActionLog', id);
          if (action.status !== 'PROPOSED') {
            throw new BusinessRuleError(
              `Cannot reject action in status ${action.status} — only PROPOSED actions can be rejected`
            );
          }
          const policy = await resolvePolicy(prisma, jwt.tenantId, AgentIdSchema.parse(action.agentId));
          if (action.requestedBy === jwt.sub ||
              (policy.autonomyLevel === 'AUTO_BOUNDED' && (policy.reviewerId !== jwt.sub ||
                !await eligibleReviewer(jwt.tenantId, jwt.sub, request.headers.authorization)))) {
            throw new BusinessRuleError('An independent eligible reviewer must decide.');
          }
          const updated = await prisma.agentActionLog.update({
            where: { id, tenantId: jwt.tenantId, status: 'PROPOSED' },
            data: {
              status: 'REJECTED',
              approvedBy: jwt.sub,
              approvedAt: new Date(),
            },
          });
          return reply.send({ success: true, data: updated });
        }
      );

      const priorityPermissions = [
        requirePermission(PERMISSIONS.SETTINGS.UPDATE), requirePermission(PERMISSIONS.ACTIVITIES.READ),
        requirePermission(PERMISSIONS.ACTIVITIES.UPDATE),
      ];
      r.post('/ai/agents/priority-proposals', { preHandler: priorityPermissions }, async (request, reply) => {
        const { taskId } = z.object({ taskId: z.string().cuid() }).strict().parse(request.body);
        const data = await proposePriority(prisma, request.user as JwtPayload, request.headers.authorization, taskId);
        return reply.code(201).send({ success: true, data });
      });
      r.post('/ai/agents/actions/:id/execute', { preHandler: priorityPermissions }, async (request, reply) => {
        const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
        const data = await applyPriority(prisma, request.user as JwtPayload, request.headers.authorization, id, false);
        return reply.send({ success: true, data });
      });
      r.post('/ai/agents/actions/:id/undo', { preHandler: priorityPermissions }, async (request, reply) => {
        const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
        const data = await applyPriority(prisma, request.user as JwtPayload, request.headers.authorization, id, true);
        return reply.send({ success: true, data });
      });

      r.post(
        '/ai/agents/pii/preview',
        { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) },
        async (request, reply) => {
          const parsed = PiiPreviewSchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid PII preview payload', parsed.error.flatten());
          }
          const result = redactPii(parsed.data.text);
          return reply.send({
            success: true,
            data: {
              redactedText: result.redactedText,
              redactedCount: result.redactedCount,
              tokens: Object.keys(result.tokenMap),
            },
          });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
