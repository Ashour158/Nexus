import { BusinessRuleError } from '@nexus/service-utils';

/**
 * Revenue document lifecycles — quote, invoice, contract.
 *
 * Status used to be a free-text field on the update route: `updateInvoice`
 * copied `data.status` straight onto the row, so an invoice could go
 * DRAFT → PAID without a payment, a paid invoice could go back to DRAFT, and a
 * void invoice could be un-voided. Each of those is a money or audit problem
 * dressed up as a UI convenience.
 *
 * This module is the single table of legal moves. It is pure data plus two
 * functions, so every service and every API surface (REST, GraphQL, the external
 * API, bulk import) can share one answer to "is this allowed?".
 */

export type DocumentKind = 'quote' | 'invoice' | 'contract';

export interface TransitionRules<S extends string> {
  /** States from which nothing can follow (except the same state). */
  terminal: S[];
  /** Allowed target states per source state. */
  allow: Record<string, S[]>;
  /**
   * Transitions that need a human (a recorded payment, a signature, an
   * approval) and therefore may not be reached by a plain field update.
   */
  humanOnly?: S[];
}

export const QUOTE_TRANSITIONS: TransitionRules<string> = {
  terminal: ['ACCEPTED', 'CONVERTED', 'SUPERSEDED', 'EXPIRED'],
  allow: {
    DRAFT: ['PENDING_APPROVAL', 'APPROVED', 'SENT', 'VOID'],
    PENDING_APPROVAL: ['DRAFT', 'APPROVED', 'REJECTED', 'VOID'],
    APPROVED: ['SENT', 'VOID'],
    SENT: ['VIEWED', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'VOID'],
    VIEWED: ['ACCEPTED', 'REJECTED', 'EXPIRED', 'VOID'],
    ACCEPTED: ['CONVERTED', 'SUPERSEDED'],
    REJECTED: ['DRAFT', 'SUPERSEDED', 'VOID'],
    EXPIRED: ['SUPERSEDED'],
    VOID: [],
    CONVERTED: [],
    SUPERSEDED: [],
  },
  humanOnly: ['ACCEPTED', 'REJECTED'],
};

export const INVOICE_TRANSITIONS: TransitionRules<string> = {
  terminal: ['PAID', 'VOID'],
  allow: {
    DRAFT: ['SENT', 'VOID'],
    SENT: ['PARTIAL', 'PAID', 'OVERDUE', 'VOID', 'UNCOLLECTIBLE'],
    PARTIAL: ['PAID', 'OVERDUE', 'VOID', 'UNCOLLECTIBLE'],
    OVERDUE: ['PARTIAL', 'PAID', 'VOID', 'UNCOLLECTIBLE'],
    PAID: [],
    VOID: [],
    UNCOLLECTIBLE: ['PARTIAL', 'PAID', 'VOID'],
  },
  // Reaching PAID means money arrived: only the payment path may set it.
  humanOnly: ['PAID'],
};

export const CONTRACT_TRANSITIONS: TransitionRules<string> = {
  terminal: ['TERMINATED'],
  allow: {
    DRAFT: ['PENDING_SIGNATURE', 'TERMINATED'],
    PENDING_SIGNATURE: ['ACTIVE', 'DRAFT', 'TERMINATED'],
    ACTIVE: ['EXPIRED', 'RENEWED', 'TERMINATED'],
    EXPIRED: ['RENEWED', 'TERMINATED'],
    RENEWED: ['ACTIVE', 'EXPIRED', 'TERMINATED'],
    TERMINATED: [],
  },
  humanOnly: ['ACTIVE'],
};

const TABLES: Record<DocumentKind, TransitionRules<string>> = {
  quote: QUOTE_TRANSITIONS,
  invoice: INVOICE_TRANSITIONS,
  contract: CONTRACT_TRANSITIONS,
};

function tableFor(kind: DocumentKind): TransitionRules<string> {
  const table = TABLES[kind];
  if (!table) throw new Error('Unknown document kind: ' + kind);
  return table;
}

export function isTerminal(kind: DocumentKind, from: string): boolean {
  return tableFor(kind).terminal.includes(from);
}

/** States reachable from `from` (empty for an unknown state, so it is safe). */
export function nextStates(kind: DocumentKind, from: string): string[] {
  return tableFor(kind).allow[from] ?? [];
}

/**
 * Can `from` move to `to`? A no-op (`from === to`) is always allowed so that
 * retried and idempotent requests do not fail, and so an update that leaves the
 * status alone never trips the guard.
 */
export function canTransition(kind: DocumentKind, from: string, to: string): boolean {
  if (from === to) return true;
  return nextStates(kind, from).includes(to);
}

/** True when reaching `to` requires a recorded human action, not a field write. */
export function requiresHumanAction(kind: DocumentKind, to: string): boolean {
  return (tableFor(kind).humanOnly ?? []).includes(to);
}

/**
 * Throws `BusinessRuleError` (HTTP 422) for an illegal move, with a message that
 * names the document, the current state and what is reachable instead — the
 * difference between a rep fixing it and a rep filing a bug.
 */
export function assertTransition(
  kind: DocumentKind,
  from: string,
  to: string,
  opts: { allowHumanOnly?: boolean; action?: string } = {}
): void {
  if (from === to) return;
  if (!canTransition(kind, from, to)) {
    const allowed = nextStates(kind, from);
    const suffix =
      allowed.length === 0
        ? kind + ' in status ' + from + ' is final'
        : 'allowed from ' + from + ': ' + allowed.join(', ');
    throw new BusinessRuleError(
      'Cannot move ' + kind + ' from ' + from + ' to ' + to + ' (' + suffix + ')'
    );
  }
  if (!opts.allowHumanOnly && requiresHumanAction(kind, to)) {
    throw new BusinessRuleError(
      (opts.action ?? 'Setting') +
        ' status ' +
        to +
        ' on a ' +
        kind +
        ' requires its own action (payment, signature or approval), not a status update'
    );
  }
}

/** Guard for a status field arriving from a generic update payload. */
export function assertStatusUpdate(
  kind: DocumentKind,
  from: string,
  to: string | undefined
): void {
  if (to === undefined) return;
  assertTransition(kind, from, to, { action: 'Setting' });
}

/** Every legal (from, to) pair — used by tests and by the OpenAPI enum docs. */
export function legalTransitions(kind: DocumentKind): Array<{ from: string; to: string }> {
  const table = tableFor(kind);
  const pairs: Array<{ from: string; to: string }> = [];
  for (const [from, targets] of Object.entries(table.allow)) {
    for (const to of targets) pairs.push({ from, to });
  }
  return pairs;
}
