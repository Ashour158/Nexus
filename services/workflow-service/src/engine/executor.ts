import { planBranches } from './branch-plan.js';
import { intentWriter } from './notification-intent.js';
import type { NexusProducer } from '@nexus/kafka';
import type { WorkflowPrisma } from '../prisma.js';
import type { ExecutionContext, NodeResult, WorkflowEdge, WorkflowNode } from './types.js';
import { createRunLog, type RunLog } from '../services/run-log.js';
import { createSlaService } from '../services/sla.service.js';
import { handleActionNode } from './nodes/action.node.js';
import { handleApprovalRequestNode } from './nodes/approval-request.node.js';
import { handleAssignNode } from './nodes/assign.node.js';
import { handleConditionNode } from './nodes/condition.node.js';
import { handleCreateActivityNode } from './nodes/create-activity.node.js';
import { handleCreateTaskNode } from './nodes/create-task.node.js';
import { handleEmailNode } from './nodes/email.node.js';
import { handleEndNode } from './nodes/end.node.js';
import { handleForkNode } from './nodes/fork.node.js';
import { handleJoinNode } from './nodes/join.node.js';
import { handleNotifyNode } from './nodes/notify.node.js';
import { handleSetFieldNode } from './nodes/set-field.node.js';
import { handleTriggerNode } from './nodes/trigger.node.js';
import { handleSlaCheckNode } from './nodes/sla-check.node.js';
import { handleValidationRuleNode } from './nodes/validation-rule.node.js';
import { handleWaitNode } from './nodes/wait.node.js';
import { handleWebhookNode } from './nodes/webhook.node.js';

function asNodes(value: unknown): WorkflowNode[] {
  return Array.isArray(value) ? (value as WorkflowNode[]) : [];
}
function asEdges(value: unknown): WorkflowEdge[] {
  return Array.isArray(value) ? (value as WorkflowEdge[]) : [];
}

export class WorkflowExecutor {
  private readonly runLog: RunLog;

  constructor(
    private readonly prisma: WorkflowPrisma,
    private readonly producer: NexusProducer
  ) {
    // Every execution keeps a readable timeline (services/run-log.ts). Writes are
    // best-effort: a logging failure never fails or changes an execution.
    this.runLog = createRunLog(prisma as never);
  }

  /** Append one entry to a workflow execution's readable log. */
  private log(
    tenantId: string,
    executionId: string,
    level: 'INFO' | 'WARN' | 'ERROR',
    step: string,
    message: string,
    extra?: { data?: unknown; durationMs?: number; error?: string }
  ): Promise<void> {
    return this.runLog.write({
      tenantId,
      runKind: 'workflow_execution',
      runId: executionId,
      level,
      step,
      message,
      data: extra?.data,
      durationMs: extra?.durationMs,
      error: extra?.error,
    });
  }

  async run(executionId: string): Promise<void> {
    const execution = await this.prisma.workflowExecution.findUnique({
      where: { id: executionId },
      include: { workflow: true, steps: { where: { status: 'COMPLETED' }, select: { nodeId: true } } },
    });
    if (!execution || execution.status!=='RUNNING') return;

    const nodes = asNodes(execution.workflow.nodes);
    const edges = asEdges(execution.workflow.edges);
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    let currentNodeId: string | null = execution.currentNodeId ?? nodes[0]?.id ?? null;

    const { _workflowChain, ...triggerPayload } = (execution.triggerPayload ?? {}) as Record<string, unknown>;
    const chain = _workflowChain as { depth?: number; rootEventId?: string } | undefined;
    const context: ExecutionContext = {
      tenantId: execution.tenantId,
      executionId: execution.id,
      workflowId: execution.workflowId,
      triggerPayload,
      causationDepth: typeof chain?.depth === 'number' ? chain.depth : 0,
      rootEventId: typeof chain?.rootEventId === 'string' ? chain.rootEventId : undefined,
      currentNodeId,
      producer: this.producer,
      sla: createSlaService(this.prisma, this.producer),
    };

    // A WAIT or approval releases the worker. Resume must still respect
    // completed nodes, even on a different process after a restart.
    const visitedCount = new Map<string, number>((execution.steps ?? []).map(step => [step.nodeId, 1]));
    let runningStepId: string | undefined;

    await this.log(
      execution.tenantId,
      execution.id,
      'INFO',
      'start',
      `Execution started (${execution.triggerType}). ${nodes.length} node(s), ${edges.length} edge(s).`,
      { data: { workflowId: execution.workflowId, triggerType: execution.triggerType } }
    );

    try {
      const continuation = planBranches(nodes, edges);
      while (currentNodeId) {
        const node = nodeById.get(currentNodeId);
        if (!node) {
          await this.log(
            execution.tenantId,
            execution.id,
            'WARN',
            'graph',
            `Execution points at node "${currentNodeId}", which is not in the workflow. Stopping here.`
          );
          throw new Error('Workflow destination no longer exists');
        }
        context.currentNodeId = currentNodeId;

        // Cycle detection — safety cap
        const visits = (visitedCount.get(currentNodeId) ?? 0) + 1;
        visitedCount.set(currentNodeId, visits);
        if (visits > 1) {
          throw new Error(`Cycle limit exceeded at node ${currentNodeId}`);
        }
        const running = await this.prisma.workflowStep.create({
          data: {
            executionId: execution.id,
            nodeId: node.id,
            nodeType: node.type,
            status: 'RUNNING',
            input: context.triggerPayload as object,
            ...(['EMAIL', 'NOTIFY'].includes(node.type) && { output: { intentVersion: execution.workflow.version } }),
            startedAt: new Date(),
          },
        });

        runningStepId = running.id;
        const nodeStartedAt = Date.now();
        const result = await this.executeNode(node, ['EMAIL', 'NOTIFY'].includes(node.type)
          ? { ...context, producer: intentWriter(this.prisma, execution.tenantId, running.id) }
          : context, edges);
        if(result.output?.skipped)throw new Error(String(result.output.reason??'Workflow action skipped'));
        // A pending JOIN must poll the same node again without tripping cycle detection.
        const polling = node.type==='JOIN' && result.pauseUntil;
        await this.prisma.workflowStep.update({
          where: { id: running.id },
          data: { status: polling?'SKIPPED':'COMPLETED', output: (result.output ?? {}) as object, completedAt: new Date() },
        });
        runningStepId = undefined;

        await this.log(
          execution.tenantId,
          execution.id,
          'INFO',
          `node:${node.id}`,
          `${node.type} node completed${result.pauseUntil ? ' and paused the execution' : ''}.`,
          { data: result.output, durationMs: Date.now() - nodeStartedAt }
        );

        if (result.pauseUntil) {
          await this.prisma.workflowExecution.update({
            where: { id: execution.id },
            data: {
              status: 'PAUSED',
              currentNodeId: result.nextNodeId ?? node.id,
              resumeAt: result.pauseUntil,
            },
          });
          await this.log(
            execution.tenantId,
            execution.id,
            'INFO',
            'paused',
            `Paused at node "${node.id}" until ${result.pauseUntil.toISOString()}.`
          );
          return;
        }

        if (result.nextNodeId !== undefined) {
          currentNodeId = result.nextNodeId;
        } else {
          // For independent paths the continuation below advances between branches.
          const outgoing = edges.filter((e) => e.from === node.id);
          const edge = outgoing.find((e) => !e.condition) ?? outgoing[0];
          currentNodeId = edge?.to ?? null;
        }

        currentNodeId ??= continuation.get(node.id) ?? null;
        await this.prisma.workflowExecution.update({
          where: { id: execution.id },
          data: { currentNodeId },
        });
      }

      await this.prisma.workflowExecution.update({
        where: { id: execution.id },
        data: {
          status: 'COMPLETED',
          completedAt: new Date(),
          currentNodeId: null,
          resumeAt: null,
        },
      });
      await this.log(execution.tenantId, execution.id, 'INFO', 'finish', 'Execution completed.');
      await this.producer.publish('nexus.automation.workflows', {
        type: 'workflow.completed' as never,
        tenantId: execution.tenantId,
        payload: { executionId: execution.id, workflowId: execution.workflowId } as never,
      });

      if (execution.parentExecId) {
        await this.prisma.workflowExecution.update({
          where: { id: execution.parentExecId },
          data: { resumeAt: new Date() }, // resume parent immediately after child branch completes
        });
        await this.resume(execution.parentExecId);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.prisma.workflowExecution.update({
        where: { id: execution.id },
        data: {
          status: 'FAILED',
          currentNodeId,
          error: message,
          completedAt: new Date(),
        },
      });
      await this.log(
        execution.tenantId,
        execution.id,
        'ERROR',
        'finish',
        'Execution failed.',
        { error: message }
      );
      if (runningStepId) {
        await this.prisma.workflowStep.update({
          where: { id: runningStepId },
          data: { status: 'FAILED', error: message, completedAt: new Date() },
        });
      }
      throw err;
    }
  }

  async resume(executionId: string): Promise<void> {
    const execution = await this.prisma.workflowExecution.findUnique({
      where: { id: executionId },
    });
    if (!execution || execution.status !== 'PAUSED') return;
    if (!execution.resumeAt || execution.resumeAt.getTime() > Date.now()) return;
    const claimed = await this.prisma.workflowExecution.updateMany({
      where: { id: executionId, tenantId: execution.tenantId, status: 'PAUSED', resumeAt: execution.resumeAt,
        currentNodeId: execution.currentNodeId },
      data: { status: 'RUNNING', resumeAt: null },
    });
    if (claimed.count === 1) await this.run(executionId);
  }

  /**
   * Resume a PAUSED execution that is waiting on an APPROVAL_REQUEST node.
   *
   * The execution is paused with `currentNodeId` pointing at the approval node.
   * On resume we advance from that node along the approved- or rejected-branch
   * edge (identified by the edge's `condition` label), falling back to the
   * default unconditional edge when the workflow does not model branches.
   *
   * Idempotent: only a PAUSED execution whose `currentNodeId` is still the
   * approval node is resumed. Flipping the status to RUNNING (in a conditional
   * update) is the guard that prevents a duplicate approval event from
   * double-resuming the same execution.
   *
   * Returns `true` when this call performed the resume, `false` when it was a
   * no-op (not found / not paused / already resumed).
   */
  async resumeFromApproval(
    executionId: string,
    outcome: 'approved' | 'rejected',expectedNodeId:string
  ): Promise<boolean> {
    const execution = await this.prisma.workflowExecution.findUnique({
      where: { id: executionId },
      include: { workflow: true },
    });
    if (!execution || execution.status !== 'PAUSED') return false;

    const nodes = asNodes(execution.workflow.nodes);
    const edges = asEdges(execution.workflow.edges);
    const approvalNodeId = execution.currentNodeId;
    if (!approvalNodeId || approvalNodeId!==expectedNodeId) return false;
    const approvalNode = nodes.find((n) => n.id === approvalNodeId);
    // Only resume executions that are genuinely parked on an approval node.
    if (!approvalNode || approvalNode.type !== 'APPROVAL_REQUEST') return false;

    // Pick the next node: prefer an edge whose condition matches the outcome
    // (e.g. condition 'approved'/'rejected', or 'true'/'false'), else the
    // default unconditional edge only on approval. A rejection requires its own path.
    const outgoing = edges.filter((e) => e.from === approvalNodeId);
    const wantLabels =
      outcome === 'approved'
        ? ['approved', 'approve', 'true', 'yes']
        : ['rejected', 'reject', 'false', 'no', 'denied'];
    const labelled = outgoing.find(
      (e) => typeof e.condition === 'string' && wantLabels.includes(e.condition.trim().toLowerCase())
    );
    const nextNodeId =
      labelled?.to ?? (outcome==='approved'?outgoing.find(e=>!e.condition)?.to:null) ?? null;

    // Idempotency guard: atomically claim the resume. Only one event wins the
    // transition PAUSED -> RUNNING for this specific approval node.
    const claim = await this.prisma.workflowExecution.updateMany({
      where: { id: executionId,tenantId:execution.tenantId,status: 'PAUSED', currentNodeId: approvalNodeId },
      data: { status: 'RUNNING', currentNodeId: nextNodeId, resumeAt: null },
    });
    if (claim.count === 0) return false; // lost the race / already resumed

    // Record the approval outcome as a step for traceability.
    try {
      await this.prisma.workflowStep.create({
        data: {
          executionId,
          nodeId: approvalNodeId,
          nodeType: 'APPROVAL_REQUEST',
          status: 'COMPLETED',
          input: {} as object,
          output: { approvalOutcome: outcome, resolvedNextNodeId: nextNodeId } as object,
          startedAt: new Date(),
          completedAt: new Date(),
        },
      });
    } catch {
      // Step logging is best-effort; never block the resume on it.
    }

    if (!nextNodeId) {
      // No onward edge — treat the approval as the terminal step.
      await this.prisma.workflowExecution.update({
        where: { id: executionId },
        data: { status: 'COMPLETED', completedAt: new Date(), currentNodeId: null, resumeAt: null },
      });
      return true;
    }

    await this.run(executionId);
    return true;
  }

  private async executeNode(
    node: WorkflowNode,
    context: ExecutionContext,
    edges: WorkflowEdge[]
  ): Promise<NodeResult> {
    switch (node.type) {
      case 'TRIGGER':
        return handleTriggerNode(node, context);
      case 'CONDITION':
        return handleConditionNode(node, context, edges);
      case 'WAIT':
        return handleWaitNode(node, context, edges);
      case 'ACTION':
        return handleActionNode(node, context);
      case 'EMAIL':
        return handleEmailNode(node, context);
      case 'WEBHOOK':
        return handleWebhookNode(node, context);
      case 'SET_FIELD':
        return handleSetFieldNode(node, context);
      case 'CREATE_ACTIVITY':
        return handleCreateActivityNode(node, context);
      case 'CREATE_TASK':
        return handleCreateTaskNode(node, context);
      case 'ASSIGN':
        return handleAssignNode(node, context);
      case 'NOTIFY':
        return handleNotifyNode(node, context);
      case 'FORK':
        return handleForkNode(node, context, this.prisma, this.producer);
      case 'JOIN':
        return handleJoinNode(node, context, this.prisma);
      case 'END':
        return handleEndNode(node, context);
      case 'APPROVAL_REQUEST':
        return handleApprovalRequestNode(node, context);
      case 'VALIDATION_RULE':
        return handleValidationRuleNode(node, context, edges);
      case 'SLA_CHECK':
        return handleSlaCheckNode(node, context, edges);
      default:
        throw new Error(`Unsupported workflow node type: ${String(node.type)}`);
    }
  }
}
  