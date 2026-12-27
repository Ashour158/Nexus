import { describe, expect, it } from 'vitest';
import type { Ticket } from '@/hooks/use-tickets';
import type { Invoice } from '@/hooks/use-invoices';
import type { Campaign } from '@/hooks/use-campaigns';
import { assigned, launches, opportunities, order, collectionBook, receivables, support, workspaces } from './workspace-model';

const today = '2026-12-21';
const now = Date.parse(today + 'T12:00:00Z');
const sale = {
  id: 'd', name: 'Renewal', ownerId: 'me', status: 'OPEN', nextStep: 'Contact buyer',
  probability: 85, expectedCloseDate: '2026-12-22', aiWinProbability: 0.32,
  aiScoredAt: today, aiLowData: false,
};

describe('role workspaces', () => {
  it.each([
    ['SUPER_ADMIN','deals'],['ADMIN','users'],['SALES_REP','deals'],['SALES_MANAGER','deals'],
    ['FINANCE','invoices'],['CUSTOMER_SUCCESS','tickets'],['MARKETING','campaigns'],['READ_ONLY','deals'],
    ['UNASSIGNED','none'],
  ])('routes %s to %s', (role, source) => {
    expect(workspaces[assigned([role])[0]!].source).toBe(source);
  });
  it('offers only assigned workspaces in stable order', () => {
    expect(assigned(['FINANCE','SALES_REP','FINANCE'])).toEqual(['SALES_REP','FINANCE']);
  });
  it('prioritizes near-term forecast disagreements for the seller, excluding closed and other owners', () => {
    const rows = [sale, { ...sale, ownerId: 'other' }, { ...sale, status: 'WON' }];
    const queue = opportunities(rows as never, today, now, 'SALES_REP', 'me');
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ rank: 3, action: 'Review forecast assumptions' });
    expect(queue[0]?.reason).toContain('53 pts');
  });
  it.each([{ aiLowData: true }, { aiScoredAt: '2025-01-01' }, { aiWinProbability: 42 }, { aiScoredAt: '2030-01-01' }])(
    'ignores unreliable estimates %o', override => {
      const [item] = opportunities([{ ...sale, ...override }] as never, today, now, 'READ_ONLY', 'me');
      expect(item?.action).toBe('View deal');
      expect(item?.reason).not.toContain('predicted');
    });
  it('distinguishes upcoming closes by date and current visible amount',()=>{
    const [shown,hidden] = opportunities([{...sale,currency:'KWD',amount:'47.125'}, {...sale,id:'two',currency:'KWD'}] as never,today,now,'SALES_REP','me');
    expect(shown?.detail).toContain('KWD');
    expect(shown?.detail).toContain('2026');
    expect(hidden?.detail).not.toContain('KWD');
  });
  it('uses the next unmet SLA and excludes closed cases', () => {
    const rows = [{ subject:'A', status:'OPEN', firstResponseDueAt: today, firstRespondedAt:today, resolutionDueAt:'2026-12-23' },
      { subject:'B', status:'OPEN', firstResponseDueAt:today }, { subject:'C', status:'CLOSED' }] as Ticket[];
    expect(support(rows, now).sort(order).map(x => x.rank)).toEqual([4,3]);
    expect(support([{ ...rows[0], assigneeId: 'owner' }] as Ticket[], now)[0].rank).toBeLessThan(3);
  });
  it('counts overdue rows beyond position 100 in their own currencies after deductions', () => {
    const rows = Array.from({length:100}, (_,i) => ({ id:String(i), status:'PAID' })) as Invoice[];
    const overdue = {id:'101',status:'PARTIAL', dueDate:'2026-12-19', outstandingAmount:'3.655', currency:'KWD'} as Invoice;
    expect(collectionBook([...rows,overdue],today)).toMatchObject({overdue:1,totals:['KWD 3.655']});
    expect(collectionBook([...rows,overdue,{...overdue,id:'102',currency:'EGP',outstandingAmount:'25'}],today))
      .toMatchObject({overdue:2,totals:['EGP 25','KWD 3.655']});
  });
  it('never recommends chasing a settled invoice', () => {
    const rows = [{ status:'SENT', dueDate:'2026-12-20', outstandingAmount:'40' }, { status:'PARTIAL', outstandingAmount:'0' }, { status:'VOID' }] as Invoice[];
    expect(receivables(rows, today).map(x => x.rank)).toEqual([4]);
  });
  it('flags missed launches before empty drafts without suggesting a resend', () => {
    const rows = [{ status:'SCHEDULED', scheduledAt:today }, { status:'DRAFT', memberCount:0 }, { status:'COMPLETED' }] as Campaign[];
    expect(launches(rows, now).sort(order).map(x => x.rank)).toEqual([4,3]);
    expect(launches([{ ...rows[1], memberCount: 1 }] as Campaign[], now)[0].rank).toBeLessThan(3);
  });
});
