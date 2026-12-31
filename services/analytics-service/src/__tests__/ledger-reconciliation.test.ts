import { describe, it, expect, vi } from 'vitest';
import type { ClickHouseClient } from '@clickhouse/client';
import { reconcileLedgers, snapshot, sameRecord } from '../services/ledger-reconciliation.js';
import { reportSource } from '../services/query.compiler.js';

const tenant = 'fixture';
const updatedAt = '2026-12-18T12:00:00.000Z';
const createdAt = '2026-01-18T12:00:00.000Z';
const quote = { id: 'q', dealId: 'd', accountId: 'a', status: 'DRAFT', currency: 'KWD', total: '16.666', createdAt, updatedAt };
const lead = { id: 'l', ownerId: 'o', source: 'EVENT', status: 'NEW', createdAt, updatedAt };
const fx = () => ({ baseAmount: 0, resolved: false, baseCurrency: '', fxAsOf: null });
const read = async (t: string, ds: string) => {
  expect(t).toBe(tenant);
  return { success: true, oldest: null, next: null, data: ds === 'quotes' ? [quote] : [] };
};

describe('source register reconciliation', () => {
  it('compares native currency and exact three-decimal totals', () => {
    expect(sameRecord(quote, { record: 'q', total: '16.66', currency: 'KWD' })).toBe(false);
    expect(sameRecord(quote, { record: 'q', total: '16.666', currency: 'USD' })).toBe(false);
    expect(sameRecord(quote, { record: 'q', total: '16.666', currency: 'KWD' })).toBe(true);
    expect(sameRecord(lead, { record: 'l', owner_id: 'o', status: 'CONVERTED', source: 'EVENT' })).toBe(false);
  });
  it('does not invent historical sales, date missing dispatches or publish business events', () => {
    expect(snapshot(tenant, quote, fx)).toMatchObject({ total: '16.666', occurred_at: '2026-01-18 12:00:00.000',
      ledger_ms: Date.parse(updatedAt), tenant_id: tenant, quote_id: 'q' });
    expect(snapshot(tenant, lead, fx)).toMatchObject({ event_type: 'lead.snapshot' });
    expect(() => snapshot(tenant, { id:'i', accountId:'a', total:'1', currency:'USD',
      status:'DRAFT', updatedAt, issuedAt:createdAt, sentAt:null }, fx)).toThrow(/dispatch/);
    for (const ds of ['quotes', 'invoices', 'leads'] as const) {
      expect(reportSource(ds,false)).toContain('ledger_ms = 0');
      expect(reportSource(ds,true)).toContain('e.ledger_ms');
    }
  });
  it('reads before writing, rechecks before claiming repair and is repeatable', async () => {
    let visible = false;
    const query = vi.fn(async () => ({ json: async () => visible ? [{record:'q',total:'16.666',currency:'KWD'}] : [] }));
    const insert = vi.fn(async () => { visible = true; });
    const client = { query, insert } as unknown as ClickHouseClient;
    const check = (apply: boolean) => reconcileLedgers(client,tenant,apply,read,async () => fx);
    expect(await check(false)).toMatchObject({checked:1, repaired:0, mismatches:1});
    expect(insert).not.toHaveBeenCalled();
    expect(await check(true)).toMatchObject({checked:1, repaired:1, mismatches:0});
    expect(await check(true)).toMatchObject({checked:1, repaired:0, mismatches:0});
    expect(insert).toHaveBeenCalledTimes(1);
    visible = false;
    insert.mockImplementation(async () => {});
    expect(await check(true)).toMatchObject({repaired:0, mismatches:1});
  });
  it('rejects malformed pages and detects a stalled source with no rows', async () => {
    const client = {} as ClickHouseClient;
    await expect(reconcileLedgers(client,tenant,false,async () => ({
      success:true, oldest:null, next:'ghost',data:[],
    }))).rejects.toThrow(/cursor/);
    const check = await reconcileLedgers(client,tenant,false,async () => ({
      success:true, oldest:'2000-01-01T00:00:00.000Z', next:null,data:[],
    }));
    expect(check.stalled).toBe(true);
  });
});
