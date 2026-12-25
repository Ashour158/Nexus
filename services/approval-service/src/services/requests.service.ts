import { TOPICS, type NexusProducer } from '@nexus/kafka';
import { BusinessRuleError, NexusError, callInternalService } from '@nexus/service-utils';
import type { ApprovalPrisma } from '../prisma.js';
import type { Prisma } from '../../../../node_modules/.prisma/approval-client/index.js';
import { resolveManager, resolveRoleApprover } from './approver-resolver.js';

type QuorumMode = 'ALL' | 'ANY' | 'N_OF_M';

interface PolicyStep {
  order: number;
  approverType: 'USER' | 'ROLE' | 'MANAGER';
  approverId?: string;
  role?: string;
  canDelegate?: boolean;
  // Quorum config for the level (all PolicySteps sharing the same `order`).
  // Optional: when unset the level behaves as ALL (legacy all-must-approve).
  quorumMode?: QuorumMode;
  quorumSize?: number;
}

// A materialized step carries the level's quorum config. Only the fields the
// level logic needs are typed here so it works against Prisma rows.
interface LevelStep {
  order: number;
  status: string;
  quorumMode?: string | null;
  quorumSize?: number | null;
}

type LevelOutcome = 'PENDING' | 'SATISFIED' | 'FAILED';

/**
 * The escalation sweep's body, taking its client as a parameter.
 *
 * The worker calls it once per tenant, inside that tenant's scope, with the
 * tenant-scoped client; the request path hands it the same client. It never sees
 * a cross-tenant client, so a statement here cannot reach another tenant's rows.
 * Extracted rather than duplicated so the two cannot drift apart in what they
 * escalate.
 */
export type EscalationClient = Pick<ApprovalPrisma, 'approvalRequest' | 'approvalStep' | '$transaction'>;

/** Minimal logger the sweep reports skipped and failed requests to. */
export interface EscalationLogger {
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

/**
 * Who takes an escalated request: the configured fallback approver, else the
 * approver of the highest existing level. Never the requester or the quote owner,
 * and never a placeholder id no inbox would match.
 */
export function escalationApprover(
  req: { requestedBy: string; steps: Array<{ order: number; approverId: string }> },
  ownerId: unknown,
  configured?: string
): string | null {
  const independent = (id: string | undefined): id is string =>
    Boolean(id) && id !== req.requestedBy && id !== ownerId;
  if (configured) return independent(configured) ? configured : null;
  const byLevel = [...req.steps].sort((a, b) => b.order - a.order);
  return byLevel.map(step => step.approverId).find(independent) ?? null;
}

export async function escalatePendingRequests(
  client: EscalationClient,
  producer: NexusProducer,
  olderThan: Date,
  log?: EscalationLogger
): Promise<number> {
  const configured = process.env.APPROVAL_ESCALATION_FALLBACK_APPROVER?.trim();
  const eligibility = new Map<string, boolean>();
  let escalated = 0;
  let lastId: string | undefined;
  for (;;) {
    const stale = await client.approvalRequest.findMany({
      where: { status: 'PENDING', createdAt: { lt: olderThan }, ...(lastId && { id: { gt: lastId } }) },
      include: { steps: true }, orderBy: { id: 'asc' }, take: 100,
    });
    for (const req of stale) {
      let escalatedStep = req.currentStep;
      try {
        const data = req.data as Record<string, unknown> | null;
        const preserveVotes = ['quote', 'quote.discount_request'].includes(req.module) && data?.quoteVersion != null;
        // The environment is process-wide. Verify once per tenant per sweep, before opening a transaction.
        if (!preserveVotes && configured && !eligibility.has(req.tenantId)) {
          eligibility.set(req.tenantId, false);
          try {
            const result = await callInternalService<{ data: Array<{ id: string; eligible: boolean }> }>({
              service: 'auth-service', baseUrl: process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000',
              method: 'POST', path: '/api/v1/internal/statement-names', tenantId: req.tenantId,
              body: { ids: [configured], approvalOwnersOnly: true },
            });
            eligibility.set(req.tenantId, result.data.some(user => user.id === configured && user.eligible === true));
          } catch {
            log?.warn({ tenantId: req.tenantId }, 'Could not verify configured approval escalation fallback');
          }
        }
        const verified = eligibility.get(req.tenantId) ? configured : undefined;
        // The callback form, not the array form: on the tenant-scoped client each
        // delegate call would open its own transaction and commit before the batch
        // it was passed to, which is not one transaction at all. The callback gets
        // the bound transaction and both statements commit with it or neither does.
        await client.$transaction(async (tx) => {
          // Escalation flags a bound commercial request for intervention.
          // Keep every independent vote and quorum in place.
          if (preserveVotes) {
            await tx.approvalRequest.update({
              where: { id: req.id, tenantId: req.tenantId, status: 'PENDING', currentStep: req.currentStep },
              data: { status: 'ESCALATED' },
            });
            return;
          }
          const nextOrder = req.steps.reduce((max, s) => Math.max(max, s.order), 0) + 1;
          const fallbackApproverId = escalationApprover({
            requestedBy: req.requestedBy,
            steps: req.steps.filter(step => step.approverId !== configured),
          }, data?.ownerId, verified);
          if (!fallbackApproverId) {
            throw new BusinessRuleError('Escalation requires an independent approver.');
          }

          await tx.approvalStep.updateMany({
            where: { requestId: req.id, status: 'PENDING' },
            data: { status: 'SKIPPED' },
          });
          if (typeof tx.approvalStep.create === 'function') {
            await tx.approvalStep.create({
              data: {
                requestId: req.id,
                order: nextOrder,
                approverId: fallbackApproverId,
                status: 'PENDING',
                quorumMode: 'ANY',
                quorumSize: 1,
              },
            });
          }
          await tx.approvalRequest.update({
            where: { id: req.id, tenantId: req.tenantId, status: 'PENDING', currentStep: req.currentStep },
            data: { status: 'ESCALATED', currentStep: nextOrder },
          });
          escalatedStep = nextOrder;
        });
        escalated += 1;
        try {
          await producer.publish(TOPICS.WORKFLOWS, {
            type: 'approval.request.escalated',
            tenantId: req.tenantId,
            payload: {
              requestId: req.id,
              module: req.module,
              recordId: req.recordId,
              currentStep: escalatedStep,
            },
          });
        } catch (err) {
          // The status is persisted; a missed event must still be visible.
          log?.warn({ err, requestId: req.id, tenantId: req.tenantId }, 'approval escalation event not published');
        }
      } catch (err) {
        // One request must not stop the sweep, but a request that cannot escalate
        // (no independent approver, concurrent decision) must not fail silently.
        log?.warn({ err, requestId: req.id, tenantId: req.tenantId }, 'approval request not escalated');
      }
    }
    if (stale.length < 100) break;
    lastId = stale[stale.length - 1]!.id;
  }
  return escalated;
}

/**
 * Normalize a level's quorum config from its steps. All steps at an order share
 * the same config; we read it from the first step and coerce to safe values.
 * ALL   => every step must be APPROVED.
 * ANY   => at least one APPROVED (quorumSize forced to 1).
 * N_OF_M => at least `quorumSize` APPROVED (clamped to [1, level size]).
 */
function levelQuorum(steps: LevelStep[]): { mode: QuorumMode; size: number } {
  const total = steps.length;
  const rawMode = (steps[0]?.quorumMode ?? 'ALL') as QuorumMode;
  const mode: QuorumMode =
    rawMode === 'ANY' || rawMode === 'N_OF_M' || rawMode === 'ALL' ? rawMode : 'ALL';
  if (mode === 'ALL') return { mode, size: total };
  if (mode === 'ANY') return { mode, size: 1 };
  // N_OF_M: clamp requested size into [1, total]; default to total when missing.
  const requested = steps[0]?.quorumSize ?? total;
  const size = Math.max(1, Math.min(total, requested));
  return { mode, size };
}

/**
 * Evaluate a single level (all steps sharing one `order`).
 *   SATISFIED — approvals already meet quorum.
 *   FAILED    — enough rejects/skips that the remaining pending + approved can
 *               no longer reach quorum (early-reject rule).
 *   PENDING   — still resolvable, not yet satisfied.
 * DELEGATED steps are re-pointed (a fresh PENDING step exists at the same
 * order) so they count as neither approved nor a live vote here.
 */
function evaluateLevel(steps: LevelStep[]): LevelOutcome {
  if (steps.length === 0) return 'SATISFIED';
  if (steps.every((s) => s.status === 'SKIPPED')) return 'SATISFIED';
  const { size } = levelQuorum(steps.filter(s => s.status !== 'DELEGATED'));
  const approved = steps.filter((s) => s.status === 'APPROVED').length;
  const pending = steps.filter((s) => s.status === 'PENDING').length;
  if (approved >= size) return 'SATISFIED';
  // Best achievable = current approvals + everything still pending.
  if (approved + pending < size) return 'FAILED';
  return 'PENDING';
}

/** Distinct level orders present in a set of steps, ascending. */
function levelOrders(steps: LevelStep[]): number[] {
  return [...new Set(steps.map((s) => s.order))].sort((a, b) => a - b);
}

/**
 * Resolve the effective approverId for a policy step. Always returns a usable
 * (non-empty) id — falls back to `requestedBy` when the approverType cannot be
 * resolved, preserving the pre-existing behavior. Never throws.
 */
async function resolveStepApprover(
  step: PolicyStep,
  tenantId: string,
  requestedBy: string,
  ownerId?: string
): Promise<string> {
  try {
    const type = step.approverType ?? 'USER';
    if (type === 'ROLE' && step.role) {
      const resolved = await resolveRoleApprover(tenantId, step.role, ownerId ? [requestedBy, ownerId] : [requestedBy], ownerId);
      if (resolved) return resolved;
    } else if (type === 'MANAGER') {
      const resolved = await resolveManager(tenantId, ownerId ?? requestedBy);
      if (resolved) return resolved;
    }
  } catch {
    /* fall through to default */
  }
  return step.approverId ?? requestedBy;
}

type Vote = { approverId: string; delegatedUntil: Date | null; delegatedFrom: string | null };

function voter(step: Vote, now = new Date()) {
  return step.delegatedUntil && step.delegatedUntil <= now ? step.delegatedFrom : step.approverId;
}

function getRequestInternal(prisma: ApprovalPrisma, tenantId: string, id: string) {
  return prisma.approvalRequest.findFirst({
    where: { tenantId, id },
    include: { steps: { orderBy: { order: 'asc' } }, policy: true },
  });
}

export function participantFilter(actorId?: string) {
  if (actorId === undefined) return {};
  return { OR: [
    { requestedBy: actorId },
    { steps: { some: { OR: [
      { approverId: actorId, delegatedUntil: null },
      { approverId: actorId, delegatedUntil: { gt: new Date() } },
      { delegatedFrom: actorId },
      { approverId: actorId, status: { in: ['APPROVED' as const, 'REJECTED' as const] } },
    ] } } },
  ] };
}

export function createRequestsService(prisma: ApprovalPrisma, producer: NexusProducer) {
  return {
    async createRequest(
      tenantId: string,
      policyId: string,
      module: string,
      recordId: string,
      requestedBy: string,
      data: Record<string, unknown>
    ) {
      const policy = await prisma.approvalPolicy.findFirst({
        where: { id: policyId, tenantId, module, isActive: true },
      });
      if (!policy) return null;
      const steps = [...((policy.steps as unknown[]) ?? [])] as PolicyStep[];
      // Finance may mandate an extra role (e.g. margin controller). Add an
      // independent level without relaxing the configured policy or quorum.
      if ((module === 'quote' || module === 'quote.discount_request') && Array.isArray(data.requiredApprovers)) {
        for (const role of data.requiredApprovers) {
          if (typeof role !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(role) ||
              steps.some(s => s.role === role || s.approverId === role)) continue;
          steps.push({ approverType:'ROLE', role, canDelegate:false,
            order: Math.max(-1, ...steps.map((s,i)=>s.order ?? i)) + 1 });
        }
      }
      // Resolve ROLE / MANAGER approvers up front (guarded, best-effort I/O).
      // Falls back to step.approverId ?? requestedBy when resolution fails so
      // the existing path is never broken.
      const resolvedApprovers = await Promise.all(
        steps.map((step) => resolveStepApprover(step, tenantId, requestedBy, typeof data.ownerId === 'string' ? data.ownerId : undefined))
      );

      // Approver integrity (Agent 5 hardening). A policy whose ROLE/MANAGER step
      // cannot be resolved used to fall back to `requestedBy`, which silently made
      // the requester their own approver — an approval that approves itself is
      // worse than a failed one. Refuse it loudly instead, naming the step.
      // An explicit `approverId` equal to the requester is refused for the same
      // reason. Set APPROVAL_ALLOW_UNRESOLVED_APPROVER=true to restore the old
      // fallback while a tenant's policies are being fixed.
      if (process.env.APPROVAL_ALLOW_UNRESOLVED_APPROVER !== 'true') {
        const broken = steps
          .map((step, i) => ({ step, i, resolved: resolvedApprovers[i] }))
          .filter(({ step, resolved }) => !resolved || (!step.approverId && resolved === requestedBy) || step.approverId === requestedBy);
        if (broken.length > 0) {
          const detail = broken
            .map(({ step, i, resolved }) => {
              const what = step.approverType === 'ROLE'
                ? `role "${step.role}" could not be resolved`
                : step.approverType === 'MANAGER'
                  ? `the manager of ${requestedBy} could not be resolved`
                  : 'no approver was named';
              return `step ${i + 1} (${step.approverType}): ${what}${resolved ? `, resolved to the requester (${resolved})` : ''}`;
            })
            .join('; ');
          throw new BusinessRuleError(
            `This approval policy cannot start: ${detail}. Name a real approver, or make sure the role/manager lookup can find one, then try again.`,
            { code: 'APPROVER_UNRESOLVED', steps: broken.map((b) => b.i) }
          );
        }
      }
      if ((module === 'quote' || module === 'quote.discount_request') && data.quoteVersion != null) {
        const levels = new Set(steps.map((step, i) => step.order ?? i));
        const required = Number(data.requiredApprovalLevel ?? 1);
        if (levels.size < required || resolvedApprovers.some(id => !id || id === requestedBy || id === data.ownerId) ||
            new Set(resolvedApprovers).size !== resolvedApprovers.length) {
          throw new BusinessRuleError('Quote policy needs enough levels with separate independent approvers.');
        }
        // A mandatory signatory may not be skipped by a quorum at their level.
        const requiredApprovers = Array.isArray(data.requiredApprovers) ? data.requiredApprovers : [];
        for (const signer of requiredApprovers) {
          const match = steps.findIndex((step, i) =>
            (step.approverType === 'ROLE' && step.role === signer) || resolvedApprovers[i] === signer);
          const selected = steps[match];
          if (!selected || steps.some((step, i) => (step.order ?? i) === (selected.order ?? match) &&
              step.quorumMode && step.quorumMode !== 'ALL')) {
            throw new BusinessRuleError('Quote policy lacks a required approver: ' + String(signer));
          }
        }
      }
      const created = await prisma.$transaction(async (tx) => {
        const req = await tx.approvalRequest.create({
          data: {
            tenantId,
            policyId,
            module,
            recordId,
            requestedBy,
            data: data as Prisma.InputJsonValue,
            status: 'PENDING',
            currentStep: 0,
          },
        });
        if (steps.length > 0) {
          // A "level" = all steps sharing the same `order`. Quorum config is a
          // per-level property; if multiple PolicySteps at the same order set
          // it, the first one wins (they are expected to agree). Legacy policies
          // omit these fields entirely -> schema defaults (ALL / null) apply,
          // reproducing all-must-approve behavior.
          const orderKey = (step: PolicyStep, i: number) => step.order ?? i;
          const quorumByOrder = new Map<number, { mode: QuorumMode; size: number | null }>();
          steps.forEach((step, i) => {
            const ord = orderKey(step, i);
            if (!quorumByOrder.has(ord) && step.quorumMode) {
              quorumByOrder.set(ord, {
                mode: step.quorumMode,
                size: step.quorumSize ?? null,
              });
            }
          });
          await tx.approvalStep.createMany({
            data: steps.map((step, i) => {
              const ord = orderKey(step, i);
              const q = quorumByOrder.get(ord);
              return {
                requestId: req.id,
                order: ord,
                approverId: resolvedApprovers[i] ?? step.approverId ?? requestedBy,
                status: 'PENDING' as const,
                quorumMode: (q?.mode ?? 'ALL') as QuorumMode,
                quorumSize: q?.mode === 'N_OF_M' ? q.size : null,
              };
            }),
          });
        }
        return req;
      });

      // Carry the resolved approvers on the event so notification-service can alert
      // them (NOT-14) without a follow-up call back into this service.
      const approverIds = Array.from(new Set(resolvedApprovers.filter((a): a is string => Boolean(a))));
      await producer.publish(TOPICS.WORKFLOWS, {
        type: 'approval.request.created',
        tenantId,
        payload: { requestId: created.id, module, recordId, approverIds },
      });
      return this.getRequest(tenantId, created.id);
    },

    async getRequest(tenantId: string, id: string, actorId?: string) {
      if (actorId) return prisma.approvalRequest.findFirst({ where: { tenantId, id, ...participantFilter(actorId) }, include: { steps: { orderBy: { order: 'asc' } }, policy: true } });
      return getRequestInternal(prisma, tenantId, id);
    },

    async listRequests(
      tenantId: string,
      module: string | undefined,
      recordId: string | undefined,
      status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'ESCALATED' | 'CANCELLED' | undefined,
      page: number,
      limit: number,
      actorId?: string
    ) {
      const where = { tenantId, module, recordId, status, ...participantFilter(actorId) };
      const [data, total] = await Promise.all([
        prisma.approvalRequest.findMany({
          where,
          include: { steps: true },
          skip: (page - 1) * limit,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
        prisma.approvalRequest.count({ where }),
      ]);
      return { data, total, page, limit };
    },

    async listMyPendingRequests(
      tenantId: string,
      approverId: string,
      page: number,
      limit: number
    ) {
      const now = new Date();
      const where = {
        tenantId,
        status: { in: ['PENDING' as const, 'ESCALATED' as const] },
        steps: { some: { status: 'PENDING' as const, OR: [
          { approverId, delegatedUntil: null }, { approverId, delegatedUntil: { gt: now } },
          { delegatedFrom: approverId, delegatedUntil: { lte: now } },
        ] } },
      };
      const [data, total] = await Promise.all([
        prisma.approvalRequest.findMany({
          where,
          include: { steps: true },
          skip: (page - 1) * limit,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
        prisma.approvalRequest.count({ where }),
      ]);
      return { data: data.map(request => ({ ...request, steps: request.steps.map(step =>
        step.status === 'PENDING' ? { ...step, approverId: voter(step, now) ?? step.approverId } : step) })), total, page, limit };
    },

    async approve(
      tenantId: string,
      requestId: string,
      approverId: string,
      comment?: string
    ) {
      const req = await prisma.approvalRequest.findFirst({
        where: { tenantId, id: requestId },
        include: { steps: { orderBy: { order: 'asc' } } },
      });
      if (!req || (req.status !== 'PENDING' && req.status !== 'ESCALATED')) return null;
      // Self-approval guard: whoever raised a request may never decide it, even if
      // a policy (or a stale step row) lists them as an approver.
      if (req.requestedBy === approverId || (['quote', 'quote.discount_request'].includes(req.module) &&
          (req.data as Record<string, unknown> | null)?.ownerId === approverId)) {
        throw new NexusError(
          'SELF_APPROVAL',
          'You raised this request, so you cannot approve or reject it. Ask another approver to decide.',
          403
        );
      }
      const pendingStep = req.steps.find(
        (s) => s.status === 'PENDING' && voter(s) === approverId
      );
      if (!pendingStep) return null;
      if ((req.module === 'quote' || req.module === 'quote.discount_request') &&
          req.steps.some(s => s.approverId === approverId && s.status === 'APPROVED')) {
        throw new BusinessRuleError('A second quote approval must come from a different approver.');
      }
      // Step ordering gate: a step may only be approved once every step with a
      // lower `order` is resolved (APPROVED / SKIPPED / DELEGATED — DELEGATED
      // steps are re-pointed but still pending, so treat only non-PENDING lower
      // steps as cleared). Reject out-of-order approvals.
      const hasEarlierPending = req.steps.some(
        (s) => s.order < pendingStep.order && s.status === 'PENDING'
      );
      if (hasEarlierPending) return null;
      const decided = new Date();
      if (voter(pendingStep, decided) !== approverId) return null;
      await prisma.approvalStep.update({
        where: { id: pendingStep.id, requestId, status: 'PENDING', approverId: pendingStep.approverId,
          request: { tenantId, status: { in: ['PENDING', 'ESCALATED'] } } },
        data: { status: 'APPROVED', approverId, comment, actionedAt: decided,
          ...(pendingStep.delegatedFrom === approverId && { delegatedFrom: null, delegatedUntil: null }) },
      });
      const allSteps = await prisma.approvalStep.findMany({
        where: { requestId },
        orderBy: { order: 'asc' },
      });
      // Group steps into levels (by `order`) and evaluate the just-actioned
      // level's quorum. Legacy single-approver ALL levels reduce to the old
      // "every step APPROVED" behavior exactly.
      const stepsByOrder = (ord: number) => allSteps.filter((s) => s.order === ord);
      const currentLevel = evaluateLevel(stepsByOrder(pendingStep.order));
      if (currentLevel === 'FAILED') {
        // Level can no longer reach quorum -> reject the whole request.
        await prisma.approvalRequest.update({
          where: { id: requestId },
          data: { status: 'REJECTED', comment: comment ?? null },
        });
        await producer.publish(TOPICS.WORKFLOWS, {
          type: 'approval.request.rejected',
          tenantId,
          payload: {
            requestId,
            ...(['finance.credit_hold', 'quote', 'quote.discount_request'].includes(req.module) ? { rejectedById: approverId } : {}),
            // requester userId — lets notification-service alert who raised it (NOT-01).
            requestedBy: req.requestedBy,
            module: req.module,
            recordId: req.recordId,
            entityType: (req.data as Record<string, unknown>)?.entityType,
            entityId: (req.data as Record<string, unknown>)?.entityId,
            data: req.data,
            comment,
          },
        });
        return this.getRequest(tenantId, requestId);
      }
      const orders = levelOrders(allSteps);
      const allLevelsSatisfied = orders.every(
        (ord) => evaluateLevel(stepsByOrder(ord)) === 'SATISFIED'
      );
      if (allLevelsSatisfied) {
        await prisma.approvalRequest.update({
          where: { id: requestId },
          data: { status: 'APPROVED' },
        });
        await producer.publish(TOPICS.WORKFLOWS, {
          type: 'approval.request.approved',
          tenantId,
          payload: {
            requestId,
            ...(['finance.credit_hold', 'quote', 'quote.discount_request'].includes(req.module) ? { approvedById: approverId } : {}),
            // requester userId — lets notification-service alert who raised it (NOT-01).
            requestedBy: req.requestedBy,
            module: req.module,
            recordId: req.recordId,
            entityType: (req.data as Record<string, unknown>)?.entityType,
            entityId: (req.data as Record<string, unknown>)?.entityId,
            data: req.data,
          },
        });
      } else {
        // Advance currentStep to the lowest level order that is not yet
        // SATISFIED (i.e. the level still awaiting quorum). Falls back to the
        // incremented value when none remain unresolved.
        const nextLevel = orders.find(
          (ord) => evaluateLevel(stepsByOrder(ord)) !== 'SATISFIED'
        );
        const nextStep = nextLevel ?? req.currentStep + 1;
        await prisma.approvalRequest.update({
          where: { id: requestId },
          data: { currentStep: nextStep },
        });
        await producer.publish(TOPICS.WORKFLOWS, {
          type: 'approval.step.advanced',
          tenantId,
          payload: { requestId, currentStep: nextStep },
        });
        if (req.module === 'quote' && nextStep > req.currentStep) {
          await producer.publish(TOPICS.QUOTES, {
            type: 'quote.approval.advanced', tenantId,
            payload: { requestId, quoteId: req.recordId, currentStep: nextStep, approvedById: approverId },
          });
        }
      }
      return this.getRequest(tenantId, requestId);
    },

    async reject(
      tenantId: string,
      requestId: string,
      approverId: string,
      comment: string
    ) {
      const req = await prisma.approvalRequest.findFirst({
        where: { tenantId, id: requestId },
        include: { steps: { orderBy: { order: 'asc' } } },
      });
      if (!req || (req.status !== 'PENDING' && req.status !== 'ESCALATED')) return null;
      // Self-approval guard: whoever raised a request may never decide it, even if
      // a policy (or a stale step row) lists them as an approver.
      if (req.requestedBy === approverId || (['quote', 'quote.discount_request'].includes(req.module) &&
          (req.data as Record<string, unknown> | null)?.ownerId === approverId)) {
        throw new NexusError(
          'SELF_APPROVAL',
          'You raised this request, so you cannot approve or reject it. Ask another approver to decide.',
          403
        );
      }
      const pendingStep = req.steps.find(
        (s) => s.status === 'PENDING' && voter(s) === approverId
      );
      if (!pendingStep) return null;
      // Record this reject, then re-evaluate the level's quorum. Under a quorum
      // level (ANY / N_OF_M) a single reject does NOT necessarily kill the
      // request — it only fails once the remaining approvals can no longer meet
      // quorum. Legacy single-approver ALL levels fail immediately, as before.
      const decided = new Date();
      if (voter(pendingStep, decided) !== approverId || req.steps.some(s => s.order < pendingStep.order && s.status === 'PENDING')) return null;
      await prisma.approvalStep.update({
        where: { id: pendingStep.id, requestId, status: 'PENDING', approverId: pendingStep.approverId,
          request: { tenantId, status: { in: ['PENDING', 'ESCALATED'] } } },
        data: { status: 'REJECTED', approverId, comment, actionedAt: decided,
          ...(pendingStep.delegatedFrom === approverId && { delegatedFrom: null, delegatedUntil: null }) },
      });
      const allSteps = await prisma.approvalStep.findMany({
        where: { requestId },
        orderBy: { order: 'asc' },
      });
      const stepsByOrder = (ord: number) => allSteps.filter((s) => s.order === ord);
      const levelOutcome = evaluateLevel(stepsByOrder(pendingStep.order));
      if (levelOutcome !== 'FAILED') {
        // Quorum still reachable — keep the request PENDING and advance
        // currentStep to the earliest unsatisfied level (unchanged if this one
        // is still open). Idempotent: does not re-touch resolved levels.
        const orders = levelOrders(allSteps);
        const nextLevel = orders.find(
          (ord) => evaluateLevel(stepsByOrder(ord)) !== 'SATISFIED'
        );
        if (nextLevel !== undefined && nextLevel !== req.currentStep) {
          await prisma.approvalRequest.update({
            where: { id: requestId },
            data: { currentStep: nextLevel },
          });
        }
        return this.getRequest(tenantId, requestId);
      }
      // Level can no longer reach quorum -> request REJECTED.
      await prisma.approvalRequest.update({
        where: { id: requestId },
        data: { status: 'REJECTED', comment },
      });
      await producer.publish(TOPICS.WORKFLOWS, {
        type: 'approval.request.rejected',
        tenantId,
        payload: {
          requestId,
          ...(['finance.credit_hold', 'quote', 'quote.discount_request'].includes(req.module) ? { rejectedById: approverId } : {}),
          // requester userId — lets notification-service alert who raised it (NOT-01).
          requestedBy: req.requestedBy,
          module: req.module,
          recordId: req.recordId,
          entityType: (req.data as Record<string, unknown>)?.entityType,
          entityId: (req.data as Record<string, unknown>)?.entityId,
          data: req.data,
          comment,
        },
      });
      return this.getRequest(tenantId, requestId);
    },

    /**
     * Delegate the current pending step to another approver. Honors the
     * PolicyStep.canDelegate flag for the matching step order — rejects when the
     * step is not delegable. Marks the original vote DELEGATED and assigns a temporary
     * vote to `delegateTo`. Returns { error } discriminants so the route
     * can map to the right HTTP status.
     */
    async delegate(
      tenantId: string,
      requestId: string,
      approverId: string,
      delegateTo: string,
      comment?: string,
      until?: Date
    ): Promise<
      | { error: 'NOT_FOUND' | 'NOT_APPROVER' | 'NOT_DELEGABLE' | 'INVALID_TARGET' }
      | { request: Awaited<ReturnType<typeof getRequestInternal>>; error?: undefined }
    > {
      const delegatedUntil = until ?? new Date(Date.now() + 86400000);
      if (!delegateTo || delegateTo === approverId || !(delegatedUntil.getTime() > Date.now())) return { error: 'INVALID_TARGET' };
      const req = await prisma.approvalRequest.findFirst({
        where: { tenantId, id: requestId },
        include: { steps: { orderBy: { order: 'asc' } }, policy: true },
      });
      if (!req || (req.status !== 'PENDING' && req.status !== 'ESCALATED')) return { error: 'NOT_FOUND' };
      const pendingStep = req.steps.find(
        (s) => s.status === 'PENDING' && voter(s) === approverId
      );
      if (!pendingStep) return { error: 'NOT_APPROVER' };
      if (pendingStep.delegatedFrom || req.steps.some(s => s.status === 'PENDING' && s.order < pendingStep.order)) {
        return { error: 'NOT_DELEGABLE' };
      }
      if (delegateTo === req.requestedBy || req.steps.some(s => s.approverId === delegateTo)) {
        return { error: 'INVALID_TARGET' };
      }
      if (req.module === 'quote' || req.module === 'quote.discount_request') {
        const data = req.data as Record<string, unknown>;
        if (delegateTo === req.requestedBy || delegateTo === data?.ownerId ||
            req.steps.some(s => s.approverId === delegateTo)) return { error: 'INVALID_TARGET' };
        if (Array.isArray(data?.requiredApprovers) && data.requiredApprovers.length) return { error: 'NOT_DELEGABLE' };
      }
      // Look up the matching PolicyStep (by order) to check canDelegate.
      const policySteps = ((req.policy?.steps as unknown[]) ?? []) as PolicyStep[];
      const policyStep = policySteps.find((s) => (s.order ?? 0) === pendingStep.order);
      if (!policyStep?.canDelegate) return { error: 'NOT_DELEGABLE' };
      await prisma.$transaction(async tx => {
        await tx.approvalStep.update({
          where: { id: pendingStep.id, requestId, approverId, status: 'PENDING',
            request: { tenantId, status: { in: ['PENDING', 'ESCALATED'] } } },
          data: { status: 'DELEGATED', actionedAt: new Date(), comment: comment ?? null },
        });
        await tx.approvalStep.create({ data: {
          requestId, order: pendingStep.order, approverId: delegateTo,
          delegatedFrom: approverId, delegatedUntil, status: 'PENDING',
          quorumMode: pendingStep.quorumMode, quorumSize: pendingStep.quorumSize,
        } });
      });
      await producer.publish(TOPICS.WORKFLOWS, {
        type: 'approval.step.delegated',
        tenantId,
        payload: {
          requestId,
          module: req.module,
          recordId: req.recordId,
          order: pendingStep.order,
          from: approverId,
          to: delegateTo, until: delegatedUntil.toISOString(),
        },
      });
      return { request: await getRequestInternal(prisma, tenantId, requestId) };
    },

    /**
     * Escalation sweep: find PENDING requests older than `olderThan` and mark
     * the request + its still-pending steps as ESCALATED. Guarded per-request so
     * one bad row never aborts the whole sweep, and Kafka publish failures are
     * swallowed. Returns the number of requests escalated.
     */
    async escalatePending(olderThan: Date): Promise<number> {
      return escalatePendingRequests(prisma, producer, olderThan);
    },

    async cancel(
      tenantId: string,
      requestId: string,
      requestedBy: string,
      isAdmin: boolean
    ) {
      const req = await prisma.approvalRequest.findFirst({
        where: { tenantId, id: requestId },
      });
      if (!req) return null;
      if (!isAdmin && req.requestedBy !== requestedBy) return null;
      if (req.status === 'CANCELLED') return req;
      if (!['PENDING', 'ESCALATED'].includes(req.status)) throw new BusinessRuleError('A completed approval cannot be cancelled.');
      return prisma.$transaction(async tx => {
        const cancelled = await tx.approvalRequest.update({
          where: { id: requestId, tenantId, status: req.status },
          data: { status: 'CANCELLED' },
        });
        if (req.module === 'quote' || req.module === 'quote.discount_request') {
          await tx.outboxMessage.create({ data: {
            tenantId, topic: TOPICS.WORKFLOWS, key: requestId, aggregateId: requestId,
            eventType: 'approval.request.cancelled', correlationId: 'cancel:' + requestId,
            headers: { eventType: 'approval.request.cancelled', source: 'approval-service', tenantId },
            payload: { requestId, module:req.module, recordId:req.recordId, actorId:requestedBy },
          } });
        }
        return cancelled;
      });
    },
  };
}
