import { currencyDigits } from './currency';

export interface SalesRow {
  id: string;
  date: string;
  customer: string;
  customerSubtitle: string;
  ownerId: string;
  ownerName: string;
  dealValue: number | null;
  currency: string;
  probability?: number;
  status: string;
}

export function summarizeSales(rows: SalesRow[]) {
  type Total = { currency: string; won: number; open: number; weighted: number; count: number; wonCount: number; openCount: number };
  const groups = new Map<string, Total>();
  for (const row of rows) {
    if (!/^[A-Z]{3}$/.test(row.currency) || row.dealValue == null || !Number.isFinite(row.dealValue)) continue;
    const { currency } = row;
    const total = groups.get(currency) ?? { currency, won: 0, open: 0, weighted: 0, count: 0, wonCount: 0, openCount: 0 };
    total.count++;
    const cents = Math.round(row.dealValue * 10 ** currencyDigits(currency));
    if (row.status === 'CLOSED WON') {
      total.won += cents;
      total.wonCount++;
    } else if (row.status === 'IN PROGRESS') {
      total.open += cents;
      total.weighted += Math.round(cents * (row.probability ?? 0) / 100);
      total.openCount++;
    }
    groups.set(currency, total);
  }
  return [...groups.values()].map(t => ({ ...t, won: t.won / 10 ** currencyDigits(t.currency), open: t.open / 10 ** currencyDigits(t.currency), weighted: t.weighted / 10 ** currencyDigits(t.currency) }));
}

export function reportCsv(rows: SalesRow[]) {
  const fields = [['Deal', 'Company', 'Close date', 'Owner', 'Status', 'Currency', 'Amount'],
    ...rows.map(r => [r.customer, r.customerSubtitle, r.date?.slice(0,10), r.ownerName, r.status, r.currency, r.dealValue])];
  return fields.map(row => row.map(value => {
    const raw = String(value ?? '');
    const safe = typeof value === 'string' && /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
    return '"' + safe.replaceAll('"', '""') + '"';
  }).join(',')).join('\r\n');
}
