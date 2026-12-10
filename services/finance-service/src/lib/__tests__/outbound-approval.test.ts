import { describe, expect, it, vi } from 'vitest';
import { evaluateOutbound, runGuarded, type OutboundRequest } from '../outbound-approval.js';

/**
 * The stop point. These tests exist to prove the effect function is *not called*
 * when a person has not approved the action — not that it usually is not.
 */

const base: OutboundRequest = {
  action: 'quote.send',
  tenantId: 't1',
  entityId: 'q1',
  actor: { kind: 'HUMAN', userId: 'user_1' },
  documentStatus: 'APPROVED',
};

describe('evaluateOutbound', () => {
  it('lets a human send an approved quote with no concession', () => {
    expect(evaluateOutbound(base).decision).toBe('PROCEED');
  });

  it('stops an API token from emailing a customer', () => {
    const decision = evaluateOutbound({ ...base, actor: { kind: 'API_TOKEN', label: 'erp' } });
    expect(decision.decision).toBe('NEEDS_HUMAN_APPROVAL');
    expect(decision.reasons.join(' ')).toContain('requires a human actor');
  });

  it('stops a service or a scheduled job from sending as the company', () => {
    for (const kind of ['SERVICE', 'SYSTEM'] as const) {
      expect(evaluateOutbound({ ...base, actor: { kind } }).decision).toBe(
        'NEEDS_HUMAN_APPROVAL'
      );
    }
  });

  it('never captures money automatically, even for a human actor', () => {
    const decision = evaluateOutbound({
      action: 'invoice.payment.capture',
      tenantId: 't1',
      entityId: 'inv1',
      actor: { kind: 'HUMAN', userId: 'user_1' },
      amount: 1200,
    });
    expect(decision.decision).toBe('NEEDS_HUMAN_APPROVAL');
    expect(decision.humanActionRequired).toContain('1200');
  });

  it('proceeds on money only when a human approval covers the exact amount', () => {
    const covered = evaluateOutbound({
      action: 'invoice.payment.capture',
      tenantId: 't1',
      entityId: 'inv1',
      actor: { kind: 'HUMAN', userId: 'user_1' },
      amount: 1200,
      approval: { approvedBy: 'cfo', approvedAt: new Date(), maxAmount: 1200 },
    });
    expect(covered.decision).toBe('PROCEED');

    const tooSmall = evaluateOutbound({
      action: 'invoice.payment.capture',
      tenantId: 't1',
      entityId: 'inv1',
      actor: { kind: 'HUMAN', userId: 'user_1' },
      amount: 1500,
      approval: { approvedBy: 'cfo', approvedAt: new Date(), maxAmount: 1200 },
    });
    expect(tooSmall.decision).toBe('NEEDS_HUMAN_APPROVAL');
  });

  it('requires an amount on a money approval, not a blank cheque', () => {
    const decision = evaluateOutbound({
      action: 'invoice.payment.refund',
      tenantId: 't1',
      entityId: 'inv1',
      actor: { kind: 'HUMAN', userId: 'user_1' },
      amount: 50,
      approval: { approvedBy: 'cfo', approvedAt: new Date() },
    });
    expect(decision.decision).toBe('NEEDS_HUMAN_APPROVAL');
  });

  it('blocks a money action with no amount or a non-positive amount', () => {
    const noAmount = evaluateOutbound({
      action: 'invoice.payment.capture',
      tenantId: 't1',
      entityId: 'inv1',
      actor: { kind: 'HUMAN', userId: 'u' },
    });
    expect(noAmount.decision).toBe('BLOCKED');

    const zero = evaluateOutbound({
      action: 'invoice.payment.capture',
      tenantId: 't1',
      entityId: 'inv1',
      actor: { kind: 'HUMAN', userId: 'u' },
      amount: 0,
    });
    expect(zero.decision).toBe('BLOCKED');
  });

  it('blocks a send from the wrong document state before anything else', () => {
    const decision = evaluateOutbound({ ...base, documentStatus: 'VOID' });
    expect(decision.decision).toBe('BLOCKED');
    expect(decision.reasons[0]).toContain('Cannot quote.send while the document is VOID');
  });

  it('routes a discount above the threshold to a manager', () => {
    const decision = evaluateOutbound({ ...base, discountPercent: 22 });
    expect(decision.decision).toBe('NEEDS_HUMAN_APPROVAL');
    expect(decision.humanActionRequired).toContain('manager');

    const covered = evaluateOutbound({
      ...base,
      discountPercent: 22,
      approval: { approvedBy: 'sales_director', approvedAt: new Date() },
    });
    expect(covered.decision).toBe('PROCEED');
  });

  it('allows a discount at or below the threshold', () => {
    expect(evaluateOutbound({ ...base, discountPercent: 10 }).decision).toBe('PROCEED');
  });
});

describe('runGuarded', () => {
  it('executes the effect when the gate proceeds', async () => {
    const effect = vi.fn(async () => 'sent');
    const outcome = await runGuarded(base, effect);
    expect(outcome).toEqual({ status: 'EXECUTED', result: 'sent' });
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it('does not call the effect when a human must approve', async () => {
    const effect = vi.fn(async () => 'sent');
    const outcome = await runGuarded(
      { ...base, actor: { kind: 'API_TOKEN', label: 'erp-sync' } },
      effect,
      { now: () => new Date('2026-12-10T09:00:00Z') }
    );
    expect(effect).not.toHaveBeenCalled();
    expect(outcome.status).toBe('PENDING_HUMAN_APPROVAL');
    if (outcome.status === 'PENDING_HUMAN_APPROVAL') {
      expect(outcome.requestedBy).toBe('erp-sync');
      expect(outcome.requestedAt).toBe('2026-12-10T09:00:00.000Z');
      expect(outcome.action).toBe('quote.send');
      expect(outcome.humanActionRequired).toContain('must review and send');
    }
  });

  it('does not call the effect for a blocked request', async () => {
    const effect = vi.fn(async () => 'sent');
    const outcome = await runGuarded({ ...base, documentStatus: 'VOID' }, effect);
    expect(effect).not.toHaveBeenCalled();
    expect(outcome.status).toBe('BLOCKED');
  });

  it('propagates an effect failure instead of swallowing it', async () => {
    await expect(
      runGuarded(base, async () => {
        throw new Error('smtp down');
      })
    ).rejects.toThrow('smtp down');
  });
});
