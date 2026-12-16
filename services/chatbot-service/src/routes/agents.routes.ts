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
import type { AutonomyLevel, TenantAutonomyPolicyConfig } from '../agents/autonomy.js';

const AgentIdSchema = z.enum([
  'whatsapp-quote-agent',
  'followup-agent',
  'data-hygiene-agent',
]);

const UpdatePolicySchema = z.object({
  autonomyLevel: z.enum(['DRAFT_ONLY', 'PROPOSE_APPROVE', 'AUTO_BOUNDED', 'AUTONOMOUS']),
  vpcOnlyAi: z.boolean().default(true),
  piiRedaction: z.boolean().default(true),
  maxAutoAmount: z.number().nonnegative().nullable().optional(),
  allowedActions: z.array(z.string().min(1).max(80)).default([]),
});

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
): Promise<TenantAutonomyPolicyConfig> {
  const row = await prisma.agentAutonomyPolicy.findFirst({
    where: { tenantId, agentId },
  });
  if (!row) {
    return {
      agentId,
      autonomyLevel: 'PROPOSE_APPROVE',
      vpcOnlyAi: true,
      piiRedaction: true,
      maxAutoAmount: null,
      allowedActions: [],
    };
  }
  return {
    agentId: row.agentId,
    autonomyLevel: row.autonomyLevel as AutonomyLevel,
    vpcOnlyAi: row.vpcOnlyAi,
    piiRedaction: row.piiRedaction,
    maxAutoAmount: row.maxAutoAmount !== null ? Number(row.maxAutoAmount) : null,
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
              globalVpcOnlyAi: process.env.VPC_ONLY_AI === 'true',
              vpcLlmConfigured: Boolean(process.env.VPC_LLM_BASE_URL),
              agents: AGENT_CATALOG,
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
                    existing.maxAutoAmount !== null ? Number(existing.maxAutoAmount) : null,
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
              updatedBy: jwt.sub,
            },
            update: {
              autonomyLevel: d.autonomyLevel,
              vpcOnlyAi: d.vpcOnlyAi,
              piiRedaction: d.piiRedaction,
              maxAutoAmount: d.maxAutoAmount ?? null,
              allowedActions: d.allowedActions,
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
            policy,
          });

          const logged = await prisma.agentActionLog.create({
            data: {
              tenantId: jwt.tenantId,
              agentId: result.agentId,
              actionType: result.actionType,
              targetEntity: result.targetEntity,
              targetId: result.targetId ?? null,
              status: result.status,
              summary: result.summary,
              reasoning: result.reasoning,
              beforeSnapshot: result.beforeSnapshot
                ? (result.beforeSnapshot as Prisma.InputJsonValue)
                : Prisma.JsonNull,
              afterSnapshot: result.afterSnapshot as Prisma.InputJsonValue,
              proposedPayload: result.proposedPayload as Prisma.InputJsonValue,
              requestedBy: jwt.sub,
              approvedBy: result.status === 'EXECUTED' ? 'AUTONOMY_POLICY' : null,
              approvedAt: result.status === 'EXECUTED' ? new Date() : null,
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
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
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
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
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
          const updated = await prisma.agentActionLog.update({
            where: { id },
            data: {
              status: 'EXECUTED',
              approvedBy: jwt.sub,
              approvedAt: new Date(),
            },
          });
          return reply.send({ success: true, data: updated });
        }
      );

      r.post(
        '/ai/agents/actions/:id/reject',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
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
          const updated = await prisma.agentActionLog.update({
            where: { id },
            data: {
              status: 'REJECTED',
              approvedBy: jwt.sub,
              approvedAt: new Date(),
            },
          });
          return reply.send({ success: true, data: updated });
        }
      );

      /**
       * 1-Click Undo (v2.0 Day 6):
       * Reverses an EXECUTED agent action and returns the captured `beforeSnapshot`.
       */
      r.post(
        '/ai/agents/actions/:id/undo',
        { preHandler: requirePermission(PERMISSIONS.DEALS.UPDATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const { id } = request.params as { id: string };
          const action = await prisma.agentActionLog.findFirst({
            where: { id, tenantId: jwt.tenantId },
          });
          if (!action) throw new NotFoundError('AgentActionLog', id);
          if (action.status !== 'EXECUTED') {
            throw new BusinessRuleError(
              `Cannot undo action in status ${action.status} — only EXECUTED actions can be undone`
            );
          }
          const updated = await prisma.agentActionLog.update({
            where: { id },
            data: {
              status: 'UNDONE',
              undoneBy: jwt.sub,
              undoneAt: new Date(),
            },
          });
          return reply.send({
            success: true,
            data: {
              action: updated,
              restoredSnapshot: updated.beforeSnapshot,
            },
          });
        }
      );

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
