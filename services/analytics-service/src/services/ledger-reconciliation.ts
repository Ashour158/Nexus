import type { ClickHouseClient } from '@clickhouse/client';
import { callInternalService } from '@nexus/service-utils';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { chDateTime } from '../lib/ch-datetime.js';
import { ratesService } from './rates.service.js';
import { ledgerRecords, reportSource } from './query.compiler.js';

const datasets = ['deals', 'leads', 'quotes', 'invoices', 'contacts', 'orders'] as const;
type Book = typeof datasets[number];
const id = z.string().min(1).max(256);
const date = z.string().datetime();
const money = z.object({
  id, accountId: id, currency: z.string().regex(/^[A-Z]{3}$/),
  total: z.string().regex(/^-?\d+(?:\.\d{1,3})?$/), status: id, updatedAt: date,
});
const revision = { tenantId: id, writtenUs: z.number().int().positive().safe() };
const orderFields = money.extend({ dealId: id.nullable(), quoteId: id.nullable(), createdAt: date });
const contactFields = z.object({ id, accountId: id, ownerId: id, isActive: z.boolean(), deletedAt: date.nullable(),
  createdAt: date, updatedAt: date });
const sourceRevision = z.string().regex(/^[1-9]\d*$/).refine(v => Number.isSafeInteger(Number(v) + 1));
const schema = {
  deals: z.object({ id, version: z.number().int().positive() }),
  leads: z.object({ id, status: id, source: id, ownerId: z.string(), createdAt: date, updatedAt: date }),
  quotes: money.extend({ dealId: id, createdAt: date }),
  orders: orderFields.extend({ sourceRevision }),
  contacts: contactFields.extend({ sourceRevision }),
  invoices: money.extend({ issuedAt: date, sentAt: date.nullable() }),
};
type Row = z.infer<typeof schema[Book]>;
const page = z.object({ success: z.literal(true), oldest: date.nullable(), next: id.nullable(),
  data: z.array(z.unknown()).max(500) });
type Projected = { record: string; revision?: string; version?: string; total?: string; currency?: string;
  account_id?: string; quote_id?: string; deal_id?: string; event_type?: string;
  status?: string; source?: string; owner_id?: string; };
type Convert = Awaited<ReturnType<typeof ratesService.getConverter>>;

// The live projection and register repair share the exact same financial fields.
// Only Finance can supply the source write time, including same-ms status changes.
export const quoteSnapshotPayload = schema.quotes.extend({
  tenantId: id, archived: z.boolean(), writtenUs: z.number().int().positive().safe(),
});

export const orderSnapshotPayload = orderFields.extend(revision);
export const contactSnapshotPayload = contactFields.extend(revision);

async function read(tenantId: string, dataset: Book, after?: string) {
  const crm = dataset === 'contacts' || dataset === 'leads' || dataset === 'deals';
  return callInternalService<unknown>({
    service: crm ? 'crm-service' : 'finance-service',
    baseUrl: crm ? (process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001')
      : (process.env.FINANCE_SERVICE_URL ?? 'http://finance-service:3002'),
    path: '/api/v1/internal/reporting/ledger', tenantId, method: 'GET',
    query: { dataset, ...(after ? { after } : {}) }, timeoutMs: 8000,
  });
}

export function sameRecord(row: Row, actual?: Projected) {
  if ('sourceRevision' in row) {
    // A → B → A can look correct while B is still in flight. A live
    // revision or its reserved repair slot must already be visible.
    const source = Number(row.sourceRevision);
    const revision = Number(actual?.revision);
    if (revision !== source && revision !== source + 1) return false;
  }
  if ('isActive' in row) {
    if (row.deletedAt) return actual?.event_type === 'contact.deleted_snapshot';
    return actual?.account_id === row.accountId && actual.owner_id === row.ownerId &&
      actual.event_type === (row.isActive ? 'contact.active_snapshot' : 'contact.inactive_snapshot');
  }
  if (!actual) return false;
  if ('quoteId' in row && (actual.account_id !== row.accountId || actual.quote_id !== (row.quoteId ?? '') ||
    actual.deal_id !== (row.dealId ?? ''))) return false;
  if ('version' in row) return Number(actual.version) === row.version;
  if ('source' in row) {
    return row.status === actual.status && row.ownerId === actual.owner_id && row.source === actual.source;
  }
  // Quote state can change without a price change. Invoices intentionally
  // represent issuance, even when collections have since changed the status.
  if ('dealId' in row && actual.status !== row.status) return false;
  return actual.currency === row.currency && actual.total != null && new Decimal(row.total).eq(actual.total);
}

// Recovery is append-only and never produces Kafka events, receipts or notifications.
// Business time drives report periods. Revision time orders an older snapshot behind
// a later domain update. Event reports exclude these rows altogether.
export function snapshot(tenantId: string, row: Row | z.infer<typeof orderSnapshotPayload> |
  z.infer<typeof contactSnapshotPayload>, convert?: Convert) {
  if ('version' in row) throw new Error('Deals require their own versioned reconciliation');
  // The trigger reserves sourceRevision + 1 exclusively for a repair of
  // this version. Any later committed mutation is at least two ticks newer.
  const common = { tenant_id: tenantId, ledger_ms: Date.parse(row.updatedAt),
    ...('sourceRevision' in row && { ledger_us: Number(row.sourceRevision) + 1 }) };
  if ('isActive' in row) return { ...common, contact_id: row.id, account_id: row.accountId,
    owner_id: row.ownerId, occurred_at: chDateTime(row.createdAt),
    event_type: row.deletedAt ? 'contact.deleted_snapshot' :
      row.isActive ? 'contact.active_snapshot' : 'contact.inactive_snapshot' };
  if ('source' in row) return { ...common, lead_id: row.id, owner_id: row.ownerId,
    source: row.source, status: row.status, company: '', occurred_at: chDateTime(row.createdAt),
    event_type: 'lead.snapshot' };
  if (!convert) throw new Error('Missing reporting currency converter');
  const fx = convert(Number(row.total), row.currency);
  const fields = { ...common, account_id: row.accountId, total: row.total, currency: row.currency,
    base_amount: fx.baseAmount, base_currency: fx.baseCurrency };
  if ('quoteId' in row) return { ...fields, order_id: row.id, quote_id: row.quoteId ?? '', deal_id: row.dealId ?? '',
    occurred_at: chDateTime(row.createdAt), status: row.status, event_type: 'order.snapshot' };
  if ('dealId' in row) return { ...fields, quote_id: row.id, deal_id: row.dealId,
    occurred_at: chDateTime(row.createdAt), status: row.status, event_type: 'quote.snapshot' };
  if (!row.sentAt) throw new Error('Cannot infer dispatch from invoice issue');
  return { ...fields, invoice_id: row.id, occurred_at: chDateTime(row.sentAt),
    status: 'SENT', event_type: 'invoice.sent' };
}

async function compare(client: ClickHouseClient, tenantId: string, dataset: Book, rows: Row[]) {
  const key = dataset.slice(0, -1) + '_id';
  const fields = dataset === 'contacts' ? 'account_id, owner_id, event_type, toString(latest_revision) AS revision'
    : dataset === 'orders' ? 'account_id, quote_id, deal_id, status, currency, toString(total) AS total, toString(latest_revision) AS revision'
    : dataset === 'leads' ? 'status, source, owner_id' : 'status, currency, toString(total) AS total';
  const query = dataset === 'deals'
    ? 'SELECT deal_id AS record, max(deal_version) AS version FROM deal_events ' +
      'WHERE tenant_id = {tenantId:String} AND deal_id IN {ids:Array(String)} GROUP BY deal_id'
    : `SELECT ${key} AS record, ${fields} FROM ${dataset === 'orders' || dataset === 'contacts' ? ledgerRecords(dataset, false, true) : reportSource(dataset, true)} WHERE ${key} IN {ids:Array(String)}`;
  // ClickHouse HTTP parameters travel in the URI. A page of 500 long
  // imported keys can exceed server/proxy limits even with bound parameters.
  const found = new Map<string, Projected>();
  const batches: string[][] = [];
  let size = 0;
  for (const row of rows) {
    const bytes = encodeURIComponent(row.id).length + 12;
    if (!batches.length || size + bytes > 7000) { batches.push([]); size = 0; }
    batches[batches.length - 1]!.push(row.id);
    size += bytes;
  }
  for (const ids of batches) {
    const result = await client.query({ query, format: 'JSONEachRow',
      query_params: { tenantId, ids }, clickhouse_settings: { max_execution_time: 10 } });
    for (const projected of await result.json<Projected>()) {
      if (!ids.includes(projected.record) || found.has(projected.record)) throw new Error('Unexpected projection key');
      found.set(projected.record, projected);
    }
  }
  return rows.filter(row => !sameRecord(row, found.get(row.id)));
}

export async function reconcileLedgers(client: ClickHouseClient, tenantId: string, repair: boolean,
  readPage = read, getConverter = () => ratesService.getConverter(tenantId)) {
  const books = { deals: 0, leads: 0, quotes: 0, invoices: 0, contacts: 0, orders: 0 };
  const coverage = { contacts: { source: 0, projected: 0 }, orders: { source: 0, projected: 0 } };
  const result = { books, coverage, checked: 0, repaired: 0, mismatches: 0, stalled: false, dealMismatches: 0 };
  let convert: Convert | undefined;
  const deadline = Date.now() + 50_000;
  for (const dataset of datasets) {
    let after: string | undefined;
    const seen = new Set<string>();
    const priorMismatches = result.mismatches;
    do {
      if (Date.now() > deadline) throw new Error('Reconciliation deadline reached');
      const batch = page.parse(await readPage(tenantId, dataset, after));
      const rows = batch.data.map(r => schema[dataset].parse(r));
      if (batch.oldest && Date.now() - Date.parse(batch.oldest) > 120_000) result.stalled = true;
      if (batch.next && batch.next !== rows.at(-1)?.id) throw new Error('Inconsistent ledger cursor');
      for (const row of rows) {
        if (seen.has(row.id)) throw new Error('Duplicate ledger record');
        seen.add(row.id);
        if ('isActive' in row && !row.deletedAt) coverage.contacts.source++;
        if ('quoteId' in row) coverage.orders.source++;
      }
      after = batch.next ?? undefined;
      if (!rows.length) break;
      books[dataset] += rows.length;
      result.checked += rows.length;
      let missing = await compare(client, tenantId, dataset, rows);
      if (dataset === 'deals') result.dealMismatches += missing.length;
      else if (repair && missing.length) {
        const writable = missing.filter(r => !('sentAt' in r) || !!r.sentAt);
        if (writable.length) {
          const fx = convert ??= await getConverter();
          await client.insert({ table: dataset.slice(0, -1) + '_events',
            values: writable.map(row => snapshot(tenantId, row, fx)), format: 'JSONEachRow' });
          const remaining = await compare(client, tenantId, dataset, missing);
          result.repaired += missing.length - remaining.length;
          missing = remaining;
        }
      }
      result.mismatches += missing.length;
    } while (after);
    if (dataset === 'orders' || dataset === 'contacts') {
      // Each expected ID has been checked above, including soft-deletion
      // tombstones. Equal cardinality then proves there are no extra live
      // identities. Scan even when the source is completely empty.
      const counts = await client.query({
        query: `SELECT toString(count()) AS projected FROM ${ledgerRecords(dataset, dataset === 'contacts')}`,
        format: 'JSONEachRow', query_params: { tenantId }, clickhouse_settings: { max_execution_time: 10 },
      });
      const count = (await counts.json<{ projected: string }>())[0]?.projected;
      if (typeof count !== 'string' || !/^\d+$/.test(count) || !Number.isSafeInteger(Number(count))) {
        throw new Error('Missing projection count');
      }
      const book = coverage[dataset];
      book.projected = Number(count);
      if (result.mismatches === priorMismatches && book.source !== book.projected) {
        throw new Error('Unmatched projected records in ' + dataset);
      }
    }
  }
  return result;
}
