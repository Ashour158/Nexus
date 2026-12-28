import { describe, expect, it, vi } from 'vitest';
import { advanceMilestone } from './commercial-milestones.consumer.js';
import { manual, policyFor } from '../services/commercial-policy.js';
import type { FinancePrisma } from '../prisma.js';

const event = {
  source: 'finance-service', tenantId: 'one', eventId: 'event', type: 'quote.accepted',
  payload: { quoteId: 'q', accountId: 'a', acceptedVersion: 3, milestones: { createOrder: true } },
};
const conversion = { ...event, type: 'quote.converted_to_order',
  payload: { orderId: 'o', accountId: 'a', draftInvoice: true } };

describe('commercial milestones', () => {
  it('defaults existing tenants and historical events to manual processing', async () => {
    const findFirst = vi.fn(async () => null);
    const db = { quoteAutomationRule: { findFirst } } as unknown as FinancePrisma;
    expect(await policyFor(db, 'one')).toEqual(manual);
    const doWork = vi.fn();
    await advanceMilestone(db, { ...event, payload: { quoteId: 'q' } }, doWork, doWork);
    await advanceMilestone(db, { ...event, source: 'other' }, doWork, doWork);
    expect(doWork).not.toHaveBeenCalled();
  });
  it('converts the accepted revision only once and refuses mismatched revisions', async () => {
    const findFirst = vi.fn().mockResolvedValueOnce({ status: 'ACCEPTED', version: 3 })
      .mockResolvedValueOnce({ status: 'CONVERTED' }).mockResolvedValueOnce({ status: 'ACCEPTED', version: 5 });
    const db = { quote: { findFirst } } as unknown as FinancePrisma;
    const convert = vi.fn();
    const run = () => advanceMilestone(db, event, convert, vi.fn());
    await run();
    await run();
    await expect(run()).rejects.toThrow('changed quote');
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'q', tenantId: 'one', accountId: 'a' } }));
    expect(convert).toHaveBeenCalledExactlyOnceWith('q', 3);
  });
  it('drafts only confirmed orders and leaves void invoices and scheduled billing untouched', async () => {
    const db = {
      salesOrder: { findFirst: vi.fn().mockResolvedValueOnce({ status: 'CANCELLED' })
        .mockResolvedValue({ status: 'CONFIRMED', quoteId: 'q' }) },
      invoice: { findFirst: vi.fn().mockResolvedValueOnce({ id: 'void' }).mockResolvedValue(null) },
      serviceEstimate: { findFirst: vi.fn().mockResolvedValue(null) },
      paymentSchedule: { findFirst: vi.fn().mockResolvedValueOnce({ id: 'scheduled' }).mockResolvedValue(null) },
    } as unknown as FinancePrisma;
    const draft = vi.fn();
    for (let i = 0; i < 4; i++) await advanceMilestone(db, conversion, vi.fn(), draft);
    expect(draft).toHaveBeenCalledExactlyOnceWith('o');
  });
});
