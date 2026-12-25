import type { UpsertValidationRuleInput, ValidateTransitionInput } from '@nexus/validation';
import type { BlueprintPrisma } from '../prisma.js';
import { alsStore } from '../request-context.js';

import { evalCriteria, evalRule } from './transition-rules.js';

/**
 * Evaluate the EXIT criteria of the stage a deal is leaving (`fromStageId`).
 *
 * Looks up the matching `PlaybookStage` (by tenant + `stageId`, narrowed by
 * pipeline when possible), then evaluates:
 *   - `exitCriteria` — an array of {@link Rule} objects, same shape/vocabulary
 *     as StageTransitionRule rules, run through {@link evalRule}.
 *   - `requiredFields` — a `string[]`; each is treated as an implicit
 *     `required_field` rule that must be present & non-empty in the snapshot.
 *
 * Returns the list of error messages for any unmet criteria (empty = all met).
 */
async function evalStageExitCriteria(
  prisma: BlueprintPrisma,
  input: ValidateTransitionInput
): Promise<string[]> {
  const tenantId = alsStore.get('tenantId') as string | undefined;
  const stage = await prisma.playbookStage.findFirst({
    where: {
      stageId: input.fromStageId,
      ...(tenantId ? { tenantId } : {}),
      playbook: { pipelineId: input.pipelineId, isActive: true },
    },
  });
  if (!stage) return [];

  const errors = evalCriteria(stage.exitCriteria, input.dealSnapshot);

  const requiredFields = stage.requiredFields;
  if (Array.isArray(requiredFields)) {
    for (const field of requiredFields) {
      if (typeof field !== 'string' || field.length === 0) continue;
      const msg = evalRule(
        {
          type: 'required_field',
          field,
          errorMessage: `Field "${field}" is required to exit this stage.`,
        },
        input.dealSnapshot
      );
      if (msg) errors.push(msg);
    }
  }

  return errors;
}

export function createValidationService(prisma: BlueprintPrisma) {
  return {
    async upsertRule(input: UpsertValidationRuleInput) {
      const existing = await prisma.stageTransitionRule.findFirst({
        where: {
          pipelineId: input.pipelineId,
          fromStageId: input.fromStageId,
          toStageId: input.toStageId,
        },
      });
      const rulesJson = input.rules as unknown as object;
      if (existing) {
        return prisma.stageTransitionRule.update({
          where: { id: existing.id },
          data: { rules: rulesJson, version: { increment: 1 } },
        });
      }
      const tid = alsStore.get('tenantId') as string;
      return prisma.stageTransitionRule.create({
        data: {
          tenantId: tid,
          pipelineId: input.pipelineId,
          fromStageId: input.fromStageId,
          toStageId: input.toStageId,
          rules: rulesJson,
        },
      });
    },

    async listRules(pipelineId: string) {
      return prisma.stageTransitionRule.findMany({
        where: { pipelineId },
        orderBy: { updatedAt: 'desc' },
      });
    },

    async validateTransition(input: ValidateTransitionInput): Promise<{
      valid: boolean;
      errors: string[];
    }> {
      const errors: string[] = [];

      // 1) Explicit StageTransitionRule rules (unchanged existing behaviour).
      const row = await prisma.stageTransitionRule.findFirst({
        where: {
          pipelineId: input.pipelineId,
          fromStageId: input.fromStageId,
          toStageId: input.toStageId,
        },
      });
      if (row) errors.push(...evalCriteria(row.rules, input.dealSnapshot));

      // A database fault must never authorize a move, or teach CRM's
      // outage cache that this pipeline has no rules.
      errors.push(...await evalStageExitCriteria(prisma, input));

      return { valid: errors.length === 0, errors };
    },
  };
}
