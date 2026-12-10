import { describe, expect, it } from 'vitest';
import { BusinessRuleError } from '@nexus/service-utils';
import {
  assertStatusUpdate,
  assertTransition,
  canTransition,
  isTerminal,
  legalTransitions,
  nextStates,
  requiresHumanAction,
} from '../revenue-state.js';

/**
 * The lifecycle table is the contract the invoice, quote and contract services
 * now share. These tests pin the moves that were previously possible through a
 * plain status update and are now refused.
 */

describe('invoice lifecycle', () => {
  it('lets a draft invoice be sent or voided, and nothing else', () => {
    expect(nextStates('invoice', 'DRAFT')).toEqual(['SENT', 'VOID']);
    expect(canTransition('invoice', 'DRAFT', 'PAID')).toBe(false);
  });

  it('refuses PAID as a plain status update', () => {
    // DRAFT → PAID is a legal shape only through the payment path.
    expect(() => assertStatusUpdate('invoice', 'DRAFT', 'PAID')).toThrow(BusinessRuleError);
    expect(() => assertStatusUpdate('invoice', 'SENT', 'PAID')).toThrow(/requires its own action/);
  });

  it('allows the payment path to reach PAID when it opts in', () => {
    expect(() =>
      assertTransition('invoice', 'SENT', 'PAID', { allowHumanOnly: true })
    ).not.toThrow();
  });

  it('treats PAID and VOID as final', () => {
    expect(isTerminal('invoice', 'PAID')).toBe(true);
    expect(isTerminal('invoice', 'VOID')).toBe(true);
    expect(nextStates('invoice', 'PAID')).toEqual([]);
    expect(() => assertStatusUpdate('invoice', 'PAID', 'DRAFT')).toThrow(/is final/);
    expect(() => assertStatusUpdate('invoice', 'VOID', 'SENT')).toThrow(/is final/);
  });

  it('walks the partial-payment path both ways', () => {
    expect(canTransition('invoice', 'SENT', 'PARTIAL')).toBe(true);
    expect(canTransition('invoice', 'PARTIAL', 'OVERDUE')).toBe(true);
    expect(canTransition('invoice', 'OVERDUE', 'PARTIAL')).toBe(true);
    expect(canTransition('invoice', 'PARTIAL', 'DRAFT')).toBe(false);
  });

  it('keeps an uncollectible invoice recoverable but not draftable', () => {
    expect(canTransition('invoice', 'UNCOLLECTIBLE', 'PAID')).toBe(true);
    expect(canTransition('invoice', 'UNCOLLECTIBLE', 'SENT')).toBe(false);
  });

  it('treats a no-op as allowed so retries are idempotent', () => {
    expect(canTransition('invoice', 'PAID', 'PAID')).toBe(true);
    expect(() => assertStatusUpdate('invoice', 'PAID', 'PAID')).not.toThrow();
    expect(() => assertStatusUpdate('invoice', 'DRAFT', undefined)).not.toThrow();
  });
});

describe('quote lifecycle', () => {
  it('requires an approval round trip before an approval-flagged quote can be sent', () => {
    expect(canTransition('quote', 'PENDING_APPROVAL', 'SENT')).toBe(false);
    expect(canTransition('quote', 'PENDING_APPROVAL', 'APPROVED')).toBe(true);
    expect(canTransition('quote', 'APPROVED', 'SENT')).toBe(true);
  });

  it('treats customer acceptance as a human action', () => {
    expect(requiresHumanAction('quote', 'ACCEPTED')).toBe(true);
    expect(() => assertStatusUpdate('quote', 'SENT', 'ACCEPTED')).toThrow(/requires its own action/);
  });

  it('closes the accepted and converted quote', () => {
    expect(isTerminal('quote', 'CONVERTED')).toBe(true);
    expect(canTransition('quote', 'ACCEPTED', 'CONVERTED')).toBe(true);
    expect(canTransition('quote', 'CONVERTED', 'DRAFT')).toBe(false);
  });

  it('lets a rejected quote be revised into a new draft or superseded', () => {
    expect(nextStates('quote', 'REJECTED')).toEqual(['DRAFT', 'SUPERSEDED', 'VOID']);
  });
});

describe('contract lifecycle', () => {
  it('requires a signature to activate and terminates for good', () => {
    expect(requiresHumanAction('contract', 'ACTIVE')).toBe(true);
    expect(() => assertStatusUpdate('contract', 'PENDING_SIGNATURE', 'ACTIVE')).toThrow(
      /requires its own action/
    );
    expect(() => assertStatusUpdate('contract', 'ACTIVE', 'DRAFT')).toThrow(/allowed from ACTIVE/);
    expect(nextStates('contract', 'TERMINATED')).toEqual([]);
  });

  it('allows renewal from active and from expired', () => {
    expect(canTransition('contract', 'ACTIVE', 'RENEWED')).toBe(true);
    expect(canTransition('contract', 'EXPIRED', 'RENEWED')).toBe(true);
    expect(canTransition('contract', 'RENEWED', 'ACTIVE')).toBe(true);
  });
});

describe('table integrity', () => {
  it('never lists a target that the table does not define', () => {
    const tables = {
      quote: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT', 'VIEWED', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'VOID', 'CONVERTED', 'SUPERSEDED'],
      invoice: ['DRAFT', 'SENT', 'PARTIAL', 'PAID', 'OVERDUE', 'VOID', 'UNCOLLECTIBLE'],
      contract: ['DRAFT', 'PENDING_SIGNATURE', 'ACTIVE', 'EXPIRED', 'TERMINATED', 'RENEWED'],
    } as const;
    for (const kind of ['quote', 'invoice', 'contract'] as const) {
      const known = new Set<string>(tables[kind]);
      for (const pair of legalTransitions(kind)) {
        expect(known.has(pair.from)).toBe(true);
        expect(known.has(pair.to)).toBe(true);
      }
    }
  });

  it('has no self-transition in the table (no-ops are handled separately)', () => {
    for (const kind of ['quote', 'invoice', 'contract'] as const) {
      for (const pair of legalTransitions(kind)) {
        expect(pair.from).not.toBe(pair.to);
      }
    }
  });

  it('describes an unknown state as having no moves instead of throwing', () => {
    expect(nextStates('invoice', 'NONSENSE')).toEqual([]);
    expect(canTransition('invoice', 'NONSENSE', 'PAID')).toBe(false);
  });
});
