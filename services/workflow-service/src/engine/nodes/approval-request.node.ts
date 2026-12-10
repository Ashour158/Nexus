import { callInternalService } from '@nexus/service-utils';
import type { ExecutionContext, NodeResult, WorkflowNode } from '../types.js';

/**
 * APPROVAL_REQUEST node — creates an approval request via the approval-service.
 * The workflow execution is paused until the approval is approved or rejected.
 *
 * Contract (approval-service's internal surface, the same one finance-service
 * uses through `callInternalService`):
 *   POST ${APPROVAL_SERVICE_URL}/api/v1/internal/approval/requests
 *   headers: x-service-token: INTERNAL_SERVICE_TOKEN, x-tenant-id
 *   body: { module, recordId, requestedBy?, policyId?, data }
 *
 * This node used to POST the end-user route above it with the mesh secret as a
 * Bearer. That route requires a user JWT, so every call was 401'd, the node threw,
 * and every workflow with an approval step failed at that step - a step nobody
 * could ever satisfy because no request was created for an approver to act on.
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
  if (cfg.requesterId) payload.requestedBy = cfg.requesterId;
  if (cfg.policyId) payload.policyId = cfg.policyId;

  const entity = `${cfg.entityType ?? 'workflow'} ${cfg.entityId ?? context.workflowId}`;

  // Dry run (AU-3): the automation-rule /test endpoint sets this so a rule can be
  // validated without performing its effects. This node's effect is a real
  // approval request in a queue an approver reads, so a simulated run must not
  // create one - it describes the request it would have created instead.
  if (context.simulate) {
    return {
      output: {
        simulated: true,
        wouldCreate: { path: '/api/v1/internal/approval/requests', body: payload },
      },
    };
  }

  let approvalRequestId: string | undefined;
  try {
    const json = await callInternalService<{ success?: boolean; data?: { id?: string } }>({
      service: 'approval-service',
      baseUrl: base,
      path: '/api/v1/internal/approval/requests',
      method: 'POST',
      tenantId: context.tenantId,
      body: payload,
      timeoutMs: 5000,
    });
    approvalRequestId = json?.data?.id;
  } catch (err) {
    // A failed approval request must FAIL the execution, not quietly complete it.
    // Returning a `FAILED` output here used to let the executor mark the step and
    // the whole run COMPLETED, so a workflow whose approval never existed looked
    // successful in the UI and in the run history. Throwing records the failure on
    // the step, marks the execution FAILED, and writes it to the readable log.
    //
    // That log is read by the people whose run failed, so the thrown message
    // carries the cause and the status only. The transport detail - host, port,
    // errno, the response body - goes to the service log, where an operator can
    // find it without the run log telling every user the mesh's topology.
    const status = statusOf(err);
    const code = codeOf(err);
    const detail = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line no-console
    console.error(
      JSON.stringify({
        level: 'error',
        service: 'workflow-service',
        component: 'approval-request-node',
        message: 'approval request could not be created',
        tenantId: context.tenantId,
        executionId: context.executionId,
        workflowId: context.workflowId,
        entityType: cfg.entityType ?? 'workflow',
        entityId: cfg.entityId ?? context.workflowId,
        code,
        status,
        detail,
      })
    );

    if (status === 404) {
      // approval-service answers 404 when no policy matches this request. There
      // is no approver to route to, so the step cannot be satisfied - say that,
      // instead of failing with a bare status the operator has to decode.
      throw new Error(
        `Approval request could not be created (${entity}): no approval policy matches this request (${code}, HTTP ${status})`
      );
    }
    throw new Error(`Approval request could not be created (${entity}): ${code}${status ? `, HTTP ${status}` : ''}`);
  }

  if (!approvalRequestId) {
    // A 2xx without an id is not an approval. Pausing on it would park the
    // workflow against a request id that names nothing.
    throw new Error(
      `Approval request could not be created (${entity}): approval-service accepted the request but returned no request id`
    );
  }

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
}

/** Error code carried by an InternalServiceError, without relying on class identity across module copies. */
function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code ? code : 'APPROVAL_REQUEST_FAILED';
}

/** HTTP status carried by an InternalServiceError, without relying on class identity across module copies. */
function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}
