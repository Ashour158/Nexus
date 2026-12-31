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
const count = (n = 0) => ({ json: async () => [{ projected: String(n) }] });
const read = async (t: string, ds: string) => {
  expect(t).toBe(tenant);
  return { success: true, oldest: null, next: null, data: ds === 'quotes' ? [quote] : [] };
};

describe('source register reconciliation', () => {
  it('compares native currency and exact three-decimal totals', () => {
    expect(sameRecord(quote, { record: 'q', total: '16.66', currency: 'KWD' })).toBe(false);
    expect(sameRecord(quote, { record: 'q', total: '16.666', currency: 'USD' })).toBe(false);
    expect(sameRecord(quote, { record: 'q', total: '16.666', currency: 'KWD', status: 'DRAFT' })).toBe(true);
    expect(sameRecord(lead, { record: 'l', owner_id: 'o', status: 'CONVERTED', source: 'EVENT' })).toBe(false);
  });
  it('detects a missed quote decision at the same price and repairs status without inventing a decision event', async () => {
    const accepted = { ...quote, status: 'ACCEPTED' };
    const amount = { record: quote.id, total: quote.total, currency: quote.currency };
    expect(sameRecord(accepted, amount)).toBe(false);
    expect(sameRecord(accepted, { ...amount, status: 'SENT' })).toBe(false);
    const query = vi.fn().mockResolvedValueOnce({ json: async () => [{ ...amount, status: 'SENT' }] })
      .mockResolvedValueOnce({ json: async () => [{ ...amount, status: 'ACCEPTED' }] }).mockResolvedValue(count());
    const insert = vi.fn();
    const client = { query, insert } as unknown as ClickHouseClient;
    const result = await reconcileLedgers(client, tenant, true, async (_, ds) => ({
      success: true, oldest: null, next: null, data: ds === 'quotes' ? [accepted] : [],
    }), async () => fx);
    expect(query.mock.calls[0][0].query).toMatch(/SELECT quote_id AS record, [^\n]*status/);
    expect(insert.mock.calls[0][0].values[0]).toMatchObject({
      status: 'ACCEPTED', event_type: 'quote.snapshot', total: '16.666', ledger_ms: Date.parse(updatedAt),
    });
    expect(result).toMatchObject({ checked: 1, repaired: 1, mismatches: 0 });
  });
  it('checks invoice issuance independently of later payment status', () => {
    const invoice = { ...quote, status: 'PAID', issuedAt: createdAt, sentAt: createdAt };
    const { dealId, ...issued } = invoice;
    expect(sameRecord(issued, { record: 'q', total: quote.total, currency: quote.currency, status: 'SENT' })).toBe(true);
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
    const query = vi.fn(async ({ query }: { query: string }) => query.includes('AS projected') ? count() : ({ json: async () => visible ? [{record:'q',total:'16.666',currency:'KWD',status:'DRAFT'}] : [] }));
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
    const client = { query: vi.fn().mockResolvedValue(count()) } as unknown as ClickHouseClient;
    await expect(reconcileLedgers(client,tenant,false,async () => ({
      success:true, oldest:null, next:'ghost',data:[],
    }))).rejects.toThrow(/cursor/);
    const check = await reconcileLedgers(client,tenant,false,async () => ({
      success:true, oldest:'2000-01-01T00:00:00.000Z', next:null,data:[],
    }));
    expect(check.stalled).toBe(true);
  });
});

describe('orders and contacts reconciliation', () => {
  it('checks links, transfers and precision even if status and totals appear equal', () => {
    const order = { ...quote, quoteId: 'q', id: 'o', sourceRevision: '1234' };
    const actual = { record: 'o', revision: '1234', account_id: 'a', deal_id: 'd', quote_id: 'q',
      currency: 'KWD', total: '16.666', status: 'DRAFT' };
    expect(sameRecord(order, actual)).toBe(true);
    for (const field of ['status', 'account_id', 'deal_id', 'quote_id']) {
      expect(sameRecord(order, { ...actual, [field]: '' })).toBe(false);
    }
    const contact = { id: 'r1', sourceRevision: '1234', ownerId: 'u1', accountId: 'a1', deletedAt: null, createdAt, updatedAt, isActive: true };
    const live = { record: 'r1', revision: '1234', account_id: 'a1', owner_id: 'u1', event_type: 'contact.active_snapshot' };
    expect(sameRecord(contact, live)).toBe(true);
    expect(sameRecord({ ...contact, deletedAt: updatedAt }, live)).toBe(false);
    expect(sameRecord({ ...contact, accountId: 'a2' }, live)).toBe(false);
    expect(sameRecord({ ...contact, ownerId: 'u2' }, live)).toBe(false);
    expect(sameRecord({ ...contact, isActive: false }, live)).toBe(false);
  });
  it('separates history and uses the newest source row before hiding cancelled and deleted records', () => {
    for (const ds of ['contacts', 'orders'] as const) {
      expect(reportSource(ds, false)).toContain('ledger_ms = 0');
      expect(reportSource(ds, true)).toContain('tuple(ledger_us, ledger_ms)');
      expect(reportSource(ds, true)).toContain('tenant_id = {tenantId:String}');
      expect(reportSource(ds, true)).toContain(ds === 'contacts' ? "event_type != 'contact.deleted_snapshot'" : "status != 'CANCELLED'");
    }
  });
});

it('backfills missing contact and order rows, then re-checks the projected links without publishing activity', async () => {
  const books: Record<string, unknown[]> = {
    orders: [{ ...quote, quoteId: null, id: 'o', sourceRevision: '1234' }],
    contacts: [{ id: 'r1', sourceRevision: '1234', ownerId: 'u1', accountId: 'a1', deletedAt: null, createdAt, updatedAt, isActive: true }],
  };
  const query = vi.fn()
    .mockResolvedValueOnce({ json: async () => [] })
    .mockResolvedValueOnce({ json: async () => [{ record: 'r1', revision: '1235', account_id: 'a1', owner_id: 'u1', event_type: 'contact.active_snapshot' }] })
    .mockResolvedValueOnce(count(1))
    .mockResolvedValueOnce({ json: async () => [] })
    .mockResolvedValueOnce({ json: async () => [{ record: 'o', revision: '1235', account_id: 'a', quote_id: '', deal_id: 'd', status: 'DRAFT',
      total: '16.666', currency: 'KWD' }] })
    .mockResolvedValueOnce(count(1));
  const insert = vi.fn();
  const client = { query, insert } as unknown as ClickHouseClient;
  const result = await reconcileLedgers(client, tenant, true,
    async (_, ds) => ({ success: true, oldest: null, next: null, data: books[ds] ?? [] }), async () => fx);
  expect(result).toMatchObject({ checked: 2, repaired: 2, mismatches: 0 });
  expect(insert.mock.calls[0][0]).toMatchObject({ table: 'contact_events', values: [{
    contact_id: 'r1', account_id: 'a1', owner_id: 'u1', ledger_us: 1235, ledger_ms: Date.parse(updatedAt) }] });
  expect(insert.mock.calls[1][0]).toMatchObject({ table: 'order_events', values: [{
    order_id: 'o', quote_id: '', deal_id: 'd', currency: 'KWD', total: '16.666', ledger_us: 1235, ledger_ms: Date.parse(updatedAt) }] });
});

describe('cutover protection against orphans and out-of-order changes', () => {
  const row = { id: 'r1', sourceRevision: '104', ownerId: 'u1', accountId: 'a1', deletedAt: null,
    createdAt, updatedAt, isActive: true };
  const projected = { record: 'r1', account_id: 'a1', owner_id: 'u1', event_type: 'contact.active_snapshot' };
  const page = (data: unknown[], next: string | null = null) => ({ success: true, oldest: null, next, data });

  it('rejects matching but stale ABA rows, delayed repairs and missing tombstones', () => {
    const order = { ...quote, quoteId: null, sourceRevision: '104' };
    const existing = { record: 'q', status: quote.status, total: quote.total, currency: quote.currency,
      account_id: 'a', quote_id: '', deal_id: 'd' };
    for (const revision of ['100', '101', '102', '103', '104', '105', '106']) {
      const accepted = revision === '104' || revision === '105';
      expect(sameRecord(row, { ...projected, revision })).toBe(accepted);
      expect(sameRecord(order, { ...existing, revision })).toBe(accepted);
    }
    const deleted = { ...row, deletedAt: updatedAt };
    expect(sameRecord(deleted)).toBe(false);
    expect(sameRecord(deleted, { ...projected, revision: '100', event_type: 'contact.deleted_snapshot' })).toBe(false);
    expect(sameRecord(deleted, { ...projected, revision: '104', event_type: 'contact.deleted_snapshot' })).toBe(true);
    expect(snapshot(tenant, deleted)).toMatchObject({ ledger_us: 105, event_type: 'contact.deleted_snapshot' });
  });

  it.each(['contacts', 'orders'])('detects extra %s when the source is empty', async ds => {
    const query = vi.fn(async ({ query, query_params }) => {
      expect(query_params).toEqual({ tenantId: tenant });
      expect(query).toContain('tenant_id = {tenantId:String}');
      expect(query).toContain('AS projected');
      return count(query.includes(ds === 'orders' ? 'order_events' : 'contact_events') ? 1 : 0);
    });
    const insert = vi.fn();
    await expect(reconcileLedgers({ query, insert } as unknown as ClickHouseClient, tenant, true,
      async () => page([]))).rejects.toThrow('Unmatched projected records in ' + ds);
    expect(insert).not.toHaveBeenCalled();
  });

  it('repairs missing soft-deletion tombstones and verifies non-deleted identity count', async () => {
    const query = vi.fn().mockResolvedValueOnce({ json: async () => [] })
      .mockResolvedValueOnce({ json: async () => [{ ...projected, revision: '105', event_type: 'contact.deleted_snapshot' }] })
      .mockResolvedValue(count());
    const insert = vi.fn();
    const result = await reconcileLedgers({ query, insert } as unknown as ClickHouseClient, tenant, true,
      async (_, ds) => page(ds === 'contacts' ? [{ ...row, deletedAt: updatedAt }] : []), async () => fx);
    expect(result).toMatchObject({ repaired: 1, mismatches: 0, coverage: { contacts: { source: 0, projected: 0 } } });
    expect(insert.mock.calls[0][0].values[0]).toMatchObject({ event_type: 'contact.deleted_snapshot', ledger_us: 105 });
  });

  it('checks every projected ID on long, multi-page source registers without overlong URI parameters', async () => {
    const records = Array.from({ length: 1001 }, (_, i) => ({ ...row, id: 'customer-' + i.toString().padStart(123, '0') }));
    const visited = new Set<string>();
    const query = vi.fn(async ({ query, query_params }) => {
      if (query.includes('AS projected')) return count(query.includes('contact_events') ? records.length : 0);
      const ids: string[] = query_params.ids;
      expect(query).toContain('max(ledger_us) AS latest_revision');
      expect(encodeURIComponent(JSON.stringify(ids)).length).toBeLessThan(8000);
      ids.forEach(id => visited.add(id));
      return { json: async () => ids.map(id => ({ ...projected, revision: '104', record: id })) };
    });
    const result = await reconcileLedgers({ query } as unknown as ClickHouseClient, tenant, false,
      async (_, ds, after) => {
        if (ds !== 'contacts') return page([]);
        const offset = after ? records.findIndex(r => r.id === after) + 1 : 0;
        const data = records.slice(offset, offset + 500);
        return page(data, data.length === 500 ? data.at(-1)!.id : null);
      });
    expect(visited.size).toBe(records.length);
    expect(result).toMatchObject({ checked: records.length, mismatches: 0,
      coverage: { contacts: { source: records.length, projected: records.length } } });
  });
});
