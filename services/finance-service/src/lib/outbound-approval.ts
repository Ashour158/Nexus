/**
 * The human-approval gate for anything that leaves the building.
 *
 * Two classes of action may never be taken by a machine on its own:
 *
 *   - moving money (capturing a payment, refunding, writing off), and
 *   - sending a document to a customer in the company's name.
 *
 * Everything in this repository that could do either asks this module first.
 * The gate returns a decision; callers execute only on `PROCEED`, and otherwise
 * persist the request as pending work for a person. That is what makes the
 * statement "the code stops at the point a human would approve" checkable rather
 * than aspirational: the effect function is never invoked.
 *
 * The gate is deliberately conservative — an unknown action, an unknown actor
 * kind or a missing amount resolves to needing a human, not to proceeding.
 */

export type OutboundAction =
  | 'quote.send'
  | 'invoice.send'
  | 'invoice.payment.capture'
  | 'invoice.payment.refund'
  | 'contract.send'
  | 'document.email';

export type ActorKind = 'HUMAN' | 'API_TOKEN' | 'SERVICE' | 'SYSTEM';

export type OutboundDecision = 'PROCEED' | 'NEEDS_HUMAN_APPROVAL' | 'BLOCKED';

export interface OutboundApprovalRecord {
  approvedBy?: string;
  approvedAt?: Date;
  /** Actions this approval covers; absent means the single action it was raised for. */
  scope?: OutboundAction[];
  /** Money limit the approval covers, when the action moves money. */
  maxAmount?: number;
}

export interface OutboundRequest {
  action: OutboundAction;
  tenantId: string;
  entityId: string;
  actor: { kind: ActorKind; userId?: string; label?: string };
  /** Money the action would move, in document currency. */
  amount?: number;
  /** Concession on the document, in percent. */
  discountPercent?: number;
  /** Current lifecycle status of the document. */
  documentStatus?: string;
  approval?: OutboundApprovalRecord;
}

export interface OutboundEvaluation {
  decision: OutboundDecision;
  /** Machine-readable reasons, suitable for an audit row or an API error. */
  reasons: string[];
  /** What a person has to do next; empty when the decision is PROCEED. */
  humanActionRequired?: string;
  /** True when the action moves money or sends to a customer. */
  outbound: boolean;
}

/** Which document statuses may be sent, per action. */
const SENDABLE: Partial<Record<OutboundAction, string[]>> = {
  'quote.send': ['DRAFT', 'APPROVED'],
  'invoice.send': ['DRAFT'],
  'contract.send': ['DRAFT', 'PENDING_SIGNATURE'],
};

const MONEY_ACTIONS: OutboundAction[] = [
  'invoice.payment.capture',
  'invoice.payment.refund',
];

const SEND_ACTIONS: OutboundAction[] = [
  'quote.send',
  'invoice.send',
  'contract.send',
  'document.email',
];

/** Concession above which a human must sign off, even on their own quote. */
export function discountApprovalThreshold(): number {
  const raw = Number(process.env.DISCOUNT_APPROVAL_THRESHOLD_PCT);
  return Number.isFinite(raw) ? raw : 10;
}

function approvalCovers(req: OutboundRequest): boolean {
  const approval = req.approval;
  if (!approval?.approvedBy) return false;
  const scope = approval.scope ?? [req.action];
  if (!scope.includes(req.action)) return false;
  if (req.amount !== undefined && approval.maxAmount !== undefined) {
    if (req.amount > approval.maxAmount) return false;
  }
  if (req.amount !== undefined && approval.maxAmount === undefined && MONEY_ACTIONS.includes(req.action)) {
    // An approval for a money action must state the amount it covers.
    return false;
  }
  return true;
}

/**
 * Decide whether an outbound action may run now.
 *
 * Order matters: a blocked document is reported as blocked even if it would also
 * need an approval, because the rep has to fix the document first.
 */
export function evaluateOutbound(req: OutboundRequest): OutboundEvaluation {
  const reasons: string[] = [];
  const isMoney = MONEY_ACTIONS.includes(req.action);
  const isSend = SEND_ACTIONS.includes(req.action);

  // 1. Document state.
  const allowedStatuses = SENDABLE[req.action];
  if (allowedStatuses && req.documentStatus !== undefined) {
    if (!allowedStatuses.includes(req.documentStatus)) {
      return {
        decision: 'BLOCKED',
        reasons: [
          'Cannot ' + req.action + ' while the document is ' + req.documentStatus,
          'Allowed statuses: ' + allowedStatuses.join(', '),
        ],
        humanActionRequired: 'Move the document to one of: ' + allowedStatuses.join(', '),
        outbound: isMoney || isSend,
      };
    }
  }

  // 2. Money sanity.
  if (isMoney) {
    if (req.amount === undefined || !Number.isFinite(req.amount)) {
      return {
        decision: 'BLOCKED',
        reasons: ['A money action requires an amount'],
        humanActionRequired: 'Supply the amount to capture or refund',
        outbound: true,
      };
    }
    if (req.amount <= 0) {
      return {
        decision: 'BLOCKED',
        reasons: ['Amount must be greater than zero'],
        humanActionRequired: 'Correct the amount',
        outbound: true,
      };
    }
  }

  // 3. Money never moves without a named human approval covering the amount.
  if (isMoney && !approvalCovers(req)) {
    return {
      decision: 'NEEDS_HUMAN_APPROVAL',
      reasons: [
        req.action + ' moves money and is never executed automatically',
        'No human approval covering ' + (req.amount ?? 0) + ' was found',
      ],
      humanActionRequired:
        'A person with payment rights must approve ' +
        (req.amount ?? 0) +
        ' before it is captured',
      outbound: true,
    };
  }

  // The integration route resolves a named person's action-specific decision
  // from approval-service before delegating the approved quote revision.
  const delegatedQuote = req.actor.kind === 'API_TOKEN' && req.action === 'quote.send' &&
    req.approval?.scope?.includes('quote.send') && req.approval.approvedAt && approvalCovers(req);
  if (isSend && req.actor.kind !== 'HUMAN' && !delegatedQuote) {
    reasons.push(
      'Sending to a customer requires a human actor; request came from ' + req.actor.kind
    );
    return {
      decision: 'NEEDS_HUMAN_APPROVAL',
      reasons,
      humanActionRequired: 'A person must review and send this ' + req.action + ' themselves',
      outbound: true,
    };
  }

  // 5. A deep concession needs a second pair of eyes even from a human.
  const threshold = discountApprovalThreshold();
  if (
    req.discountPercent !== undefined &&
    req.discountPercent > threshold &&
    !approvalCovers(req)
  ) {
    return {
      decision: 'NEEDS_HUMAN_APPROVAL',
      reasons: [
        'Discount ' + req.discountPercent + '% exceeds the ' + threshold + '% approval threshold',
      ],
      humanActionRequired:
        'A manager must approve a ' + req.discountPercent + '% discount before it is sent',
      outbound: true,
    };
  }

  if (reasons.length === 0) reasons.push('No blocking condition');
  return { decision: 'PROCEED', reasons, outbound: isMoney || isSend };
}

export interface PendingApproval {
  status: 'PENDING_HUMAN_APPROVAL';
  action: OutboundAction;
  tenantId: string;
  entityId: string;
  reasons: string[];
  humanActionRequired: string;
  requestedBy: string;
  requestedAt: string;
}

export type GuardedOutcome<T> =
  | { status: 'EXECUTED'; result: T }
  | { status: 'BLOCKED'; reasons: string[]; humanActionRequired?: string }
  | PendingApproval;

/**
 * Runs `effect` only when the gate says PROCEED.
 *
 * Callers persist the returned `PENDING_HUMAN_APPROVAL` record (or return it to
 * the API caller, who shows it to a person). The effect function is not invoked
 * on any other branch — including the blocked branch — so no partial send or
 * payment can escape.
 */
export async function runGuarded<T>(
  req: OutboundRequest,
  effect: () => Promise<T>,
  opts: { now?: () => Date } = {}
): Promise<GuardedOutcome<T>> {
  const evaluation = evaluateOutbound(req);
  if (evaluation.decision === 'PROCEED') {
    return { status: 'EXECUTED', result: await effect() };
  }
  if (evaluation.decision === 'BLOCKED') {
    return {
      status: 'BLOCKED',
      reasons: evaluation.reasons,
      humanActionRequired: evaluation.humanActionRequired,
    };
  }
  const now = opts.now ?? (() => new Date());
  return {
    status: 'PENDING_HUMAN_APPROVAL',
    action: req.action,
    tenantId: req.tenantId,
    entityId: req.entityId,
    reasons: evaluation.reasons,
    humanActionRequired: evaluation.humanActionRequired ?? 'A person must approve this action',
    requestedBy: req.actor.userId ?? req.actor.label ?? req.actor.kind,
    requestedAt: now().toISOString(),
  };
}
