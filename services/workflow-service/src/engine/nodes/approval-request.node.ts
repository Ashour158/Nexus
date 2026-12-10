import { callInternalService } from '@nexus/service-utils';
import type { ExecutionContext, NodeResult, WorkflowNode } from '../types.js';

/**
 * APPROVAL_REQUEST node — creates an approval request via the approval-service.
 * The workflow execution is paused until the approval is approved or rejected.
 *
 * Contract (verified against approval-service requests.routes.ts CreateSchema and
 * the working caller in finance-service/src/lib/discount-approval.ts):
 *   POST ${APPROVAL_SERVICE_URL}/api/v1/approval/requests
 *   body: { module, recordId, requestedBy?, policyId?, data }
 *
 * Config:
 *   - policyId: string — optional explicit approval policy (else matched by module/data)
 *   - entityType: string — mapped to `module` (e.g. 'quote', 'deal', 'contract')
 *   - entityId: string — mapped to `recordId` (the record to request approval for)
 *   - requesterId: string — mapped to `requestedBy` (who is requesting approval)
 *   - notes: string — optional context, carried inside `data`
 *
 * Resume correlation:
 *   `workflowExecutionId` is echoed inside `data`. approval-service persists that
 *   `data` blob and re-emits it on the approval.request.approved/rejected events,
 *   so the approval consumer's `findPausedExecutionForApproval` can read
 *   `payload.data.workflowExecutionId` and resume this exact paused execution.
 */
export async function handleApprovalRequestNode(
  node: WorkflowNode,
  context: ExecutionContext
): Promise<NodeResult> {
  const cfg = (node.config ?? {}) as {
    policyId?: string;
    entityType?: string;
    entityId?: string;
    requesterId?: string;
    notes?: string;
  };

  // Base URL of approval-service (no path suffix); default matches the fleet port.
  // Strip a trailing `/api/v1` (and any trailing slash) so we can append the full
  // route path unambiguously, matching how finance-service calls it.
  // approval-service listens on 3014 (see its index.ts), not 3016. Prod sets
  // APPROVAL_SERVICE_URL explicitly so this only bit a local run with the env
  // unset — but a wrong default is a latent footgun, so correct it.
  const rawBase = process.env.APPROVAL_SERVICE_URL ?? 'http://localhost:3014';
  const base = rawBase.replace(/\/+$/, '').replace(/\/api\/v1$/, '');

  const payload: {
    module: string;
    recordId: string;
    requestedBy?: string;
    policyId?: string;
    data: Record<string, unknown>;
  } = {
    module: cfg.entityType ?? 'workflow',
    recordId: cfg.entityId ?? context.workflowId,
    data: {
      // Correlation key the resume path relies on — MUST be echoed back on the event.
      workflowExecutionId: context.executionId,
      workflowId: context.workflowId,
      entityType: cfg.entityType,
      entityId: cfg.entityId,
      notes: cfg.notes,
      reason: 'WORKFLOW_APPROVAL',
    },
  };
  // The internal route requires an explicit requester: it has no end-user JWT to
  // fall back to, and it must not guess an actor. A workflow that cannot name
  // who is asking is a misconfiguration, not something to send anonymously.
  if (!cfg.requesterId) {
    throw new Error(
      `APPROVAL_REQUEST node ${node.id} has no config.requesterId; an approval request must name the user it is raised for.`
    );
  }
  payload.requestedBy = cfg.requesterId;
  if (cfg.policyId) payload.policyId = cfg.policyId;

  try {
    // Internal route + x-service-token. The end-user route this used to call
    // rejects a mesh token sent as a Bearer, so every APPROVAL_REQUEST node
    // failed its run. requestedBy is an explicit field: the route never infers
    // the requester from a header.
    const json = await callInternalService<{ data?: { id?: string } }>({
      service: 'approval-service',
      baseUrl: base,
      path: '/api/v1/internal/approval/requests',
      method: 'POST',
      tenantId: context.tenantId,
      body: payload,
    });
    const approvalRequestId = json.data?.id;

    // Pause execution — will be resumed by Kafka event from approval-service.
    const pauseUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days max

    return {
      nextNodeId: null,
      pauseUntil,
      output: {
        // Persisted on the step so findPausedExecutionForApproval can also
        // correlate by approvalRequestId as a fallback to workflowExecutionId.
        approvalRequestId,
        status: 'PENDING',
        message: 'Approval request created; workflow paused pending response',
      },
    };
  } catch (err) {
    // A failed approval request must FAIL the execution, not quietly complete it.
    // Returning a `FAILED` output here used to let the executor mark the step and
    // the whole run COMPLETED, so a workflow whose approval never existed looked
    // successful in the UI and in the run history. Throwing records the failure on
    // the step, marks the execution FAILED, and writes it to the readable log.
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Approval request could not be created (${cfg.entityType ?? 'workflow'} ${cfg.entityId ?? context.workflowId}): ${message}`
    );
  }
}
