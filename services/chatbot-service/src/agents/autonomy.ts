/**
 * Per-Tenant Autonomy Matrix Evaluator (v2.0 Day 6).
 *
 * Determines whether an agent action may execute automatically or must wait in
 * `PROPOSED` state for explicit human approval. High-risk financial/destructive
 * actions NEVER auto-execute regardless of tenant autonomy setting.
 */

export type AutonomyLevel = 'DRAFT_ONLY' | 'PROPOSE_APPROVE' | 'AUTO_BOUNDED' | 'AUTONOMOUS';

export type TenantAutonomyPolicyConfig = {
  agentId: string;
  autonomyLevel: AutonomyLevel;
  vpcOnlyAi: boolean;
  piiRedaction: boolean;
  maxAutoAmount?: number | null;
  allowedActions: string[];
};

export type AutonomyDecision = {
  autoExecute: boolean;
  resultingStatus: 'PROPOSED' | 'EXECUTED';
  reason: string;
};

/** Actions that ALWAYS require explicit human approval, even under AUTONOMOUS mode. */
const ALWAYS_APPROVAL_REQUIRED_ACTIONS = new Set([
  'DISCOUNT_OVERRIDE',
  'CREDIT_OVERRIDE',
  'INVOICE_VOID',
  'RECORD_HARD_DELETE',
  'SUBSIDIARY_DEACTIVATE',
]);

export function evaluateAutonomyDecision(params: {
  policy: TenantAutonomyPolicyConfig;
  actionType: string;
  estimatedAmount?: number | null;
}): AutonomyDecision {
  const { policy, actionType, estimatedAmount } = params;

  if (ALWAYS_APPROVAL_REQUIRED_ACTIONS.has(actionType)) {
    return {
      autoExecute: false,
      resultingStatus: 'PROPOSED',
      reason: `Action "${actionType}" is high-risk and always requires human approval.`,
    };
  }

  switch (policy.autonomyLevel) {
    case 'DRAFT_ONLY':
      return {
        autoExecute: false,
        resultingStatus: 'PROPOSED',
        reason: 'Policy is DRAFT_ONLY — proposal saved for review.',
      };

    case 'PROPOSE_APPROVE':
      return {
        autoExecute: false,
        resultingStatus: 'PROPOSED',
        reason: 'Policy is PROPOSE_APPROVE — awaiting explicit human approval.',
      };

    case 'AUTO_BOUNDED': {
      const actionAllowed =
        policy.allowedActions.length === 0 || policy.allowedActions.includes(actionType);
      if (!actionAllowed) {
        return {
          autoExecute: false,
          resultingStatus: 'PROPOSED',
          reason: `Action "${actionType}" is outside AUTO_BOUNDED allow-list.`,
        };
      }
      if (
        policy.maxAutoAmount !== undefined &&
        policy.maxAutoAmount !== null &&
        estimatedAmount !== undefined &&
        estimatedAmount !== null &&
        estimatedAmount > policy.maxAutoAmount
      ) {
        return {
          autoExecute: false,
          resultingStatus: 'PROPOSED',
          reason: `Amount ${estimatedAmount} exceeds AUTO_BOUNDED cap (${policy.maxAutoAmount}).`,
        };
      }
      return {
        autoExecute: true,
        resultingStatus: 'EXECUTED',
        reason: 'Within AUTO_BOUNDED policy thresholds — executed with 1-click undo snapshot.',
      };
    }

    case 'AUTONOMOUS':
      return {
        autoExecute: true,
        resultingStatus: 'EXECUTED',
        reason: 'Policy is AUTONOMOUS — executed with 1-click undo snapshot.',
      };
  }
}
