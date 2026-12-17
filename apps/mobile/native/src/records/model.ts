import type { ApiClient } from '../api';

export const modules = ['deals', 'accounts', 'contacts', 'tasks'] as const;
export type Module = typeof modules[number];
export type Row = Record<string, unknown> & { id: string };
export type Target = { entity: 'account' | 'deal' | 'contact'; entityId: string; label: string; baseUpdatedAt?: string };
export type Section = Module | 'approvals';
export type Detail = [string, string];
export type Page = { rows: Row[]; next: number | null };
const pageSize = 40;

export function fields(input: unknown): Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? input as Record<string, unknown> : {};
}

export function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

export function human(value: unknown) {
  return text(value).replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase());
}

export function date(value: unknown, includeTime = false) {
  const raw = text(value);
  const parsed = new Date(raw);
  if (!raw || !Number.isFinite(parsed.getTime())) return '';
  return parsed.toLocaleString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric',
    ...(includeTime ? { hour: '2-digit', minute: '2-digit' } : { timeZone: 'UTC' }),
  });
}

/** Keep the server's decimal text intact, even beyond JS's safe integer range. */
export function money(value: unknown, currency: unknown) {
  const raw = text(value);
  if (!/^-?\d+(?:\.\d+)?$/.test(raw)) return '';
  const [whole, fraction] = raw.split('.');
  const grouped = (whole ?? '').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return [text(currency), fraction ? grouped + '.' + fraction : grouped].filter(Boolean).join(' ');
}

export function name(section: Module, row: Row) {
  if (section === 'contacts') return [text(row.firstName), text(row.lastName)].filter(Boolean).join(' ') || text(row.email) || 'Contact';
  return text(section === 'tasks' ? row.subject : row.name) || 'Untitled';
}

export function label(section: Module, row: Row): string {
  const list = {
    deals: [text(fields(row.account).name), text(fields(row.stage).name) || human(row.status), date(row.expectedCloseDate)],
    accounts: [text(row.industry), text(row.city), text(row.country)],
    contacts: [text(row.jobTitle), text(fields(row.account).name) || text(row.email)],
    tasks: [human(row.priority), date(row.dueDate, true)],
  };
  return list[section].filter(Boolean).join(' · ');
}

export function summary(section: Module, row: Row) {
  if (section === 'deals') return money(row.amount, row.currency);
  if (section === 'accounts') return human(row.status);
  if (section === 'tasks') return human(row.status);
  return '';
}

export function details(section: Module, row: Row): Detail[] {
  const common: Detail[] = [['Email', text(row.email)], ['Mobile', text(row.mobile)], ['Phone', text(row.phone)],
    ['Location', [text(row.city), text(row.country)].filter(Boolean).join(', ')]];
  const groups: Record<Module, Detail[]> = {
    accounts: [['Industry', text(row.industry)], ['Website', text(row.website)], ...common,
      ['Payment terms', text(row.paymentTerms)], ['Description', text(row.description)]],
    contacts: [['Account', text(fields(row.account).name)], ['Role', text(row.jobTitle)], ['Team', text(row.department)], ...common],
    deals: [['Account', text(fields(row.account).name)], ['Pipeline', text(fields(row.pipeline).name)],
      ['Stage', text(fields(row.stage).name)], ['Status', human(row.status)],
      ['Probability', text(row.probability) && text(row.probability) + '%'],
      ['Expected close', date(row.expectedCloseDate)], ['Next step', text(row.nextStep)], ['Description', text(row.description)]],
    tasks: [['Priority', human(row.priority)], ['Due', date(row.dueDate, true)], ['Description', text(row.description)],
      ['Outcome', text(row.outcome)]],
  };
  return [...groups[section], ['Last updated', date(row.updatedAt, true)] as Detail].filter(([, value]) => value);
}

export function target(section: Module, row: Row): Target | null {
  if (section === 'tasks') return null;
  const map = { deals: 'deal', accounts: 'account', contacts: 'contact' } as const;
  return { entity: map[section], entityId: row.id, label: name(section, row), baseUpdatedAt: text(row.updatedAt) || undefined };
}

/** Only explicitly international phone numbers can become a WhatsApp link.
 * Do not guess a country or include a message, CRM fields or a tracking token. */
export function whatsapp(row: Record<string, unknown>) {
  if (row.doNotCall || row.whatsappOptOut || row.doNotContact) return null;
  for (const candidate of [row.mobileE164, row.mobile, row.phoneE164, row.phone]) {
    const number = text(candidate).replace(/[\s().-]/g, '').replace(/^00/, '+');
    if (/^\+[1-9]\d{7,14}$/.test(number)) return 'https://wa.me/' + number.slice(1);
  }
  return null;
}

export function recordPath(section: Section, id?: string) {
  const root = '/api/v1/' + (section === 'approvals' ? 'approval/requests' : section);
  if (!id) return root + (section === 'approvals' ? '/mine' : '');
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid record ID');
  return root + '/' + encodeURIComponent(id);
}

function isRow(value: unknown): value is Row {
  return typeof fields(value).id === 'string' && Boolean(text(fields(value).id));
}

function payload(response: unknown) {
  const envelope = fields(response);
  if (envelope.success !== true || !envelope.data) throw new Error('Unexpected service response');
  return fields(envelope.data);
}

export function record(response: unknown, id: string): Row {
  const row = payload(response);
  if (!isRow(row) || row.id !== id || row.deletedAt) throw new Error('Record unavailable');
  return row;
}

export function approvalKind(row: Row) {
  switch (row.module) {
    case 'quote.discount_request': return 'Discount';
    case 'finance.credit_hold': return 'Credit';
    case 'quote': return 'Quote';
    default: return null;
  }
}

export function matches(section: Section, row: Row, query: string) {
  if (row.deletedAt) return false;
  if (section === 'approvals') return row.status === 'PENDING' && !!approvalKind(row);
  if (section !== 'tasks') return true;
  return row.type === 'TASK' && [row.subject, row.description, row.priority, row.status]
    .some(value => human(value).toLowerCase().includes(query.trim().toLowerCase()));
}

export async function loadPage(
  api: ApiClient, section: Section, query: string, page: number, current: () => boolean,
): Promise<Page> {
  const localFilter = section === 'approvals' || (section === 'tasks' && !!query);
  const serverQuery = query && !localFilter ? '&search=' + encodeURIComponent(query) : '';
  const rows: Row[] = [];
  // /tasks and /approval/requests/mine do not support server-side text or
  // module filters. Scan forward in bounded batches, keeping the next page.
  for (let i = 0; i < 5 && current(); i++) {
    const route = recordPath(section) + '?limit=' + pageSize + '&page=' + page + serverQuery;
    const body = payload(await api.get<unknown>(route));
    const batch = section === 'tasks' ? body.rows : body.data;
    if (!Array.isArray(batch) || typeof body.total !== 'number' || body.page !== page ||
        !Number.isInteger(body.limit) || Number(body.limit) < 1) throw new Error('Invalid record page');
    rows.push(...batch.filter(isRow).filter(item => matches(section, item, query)));
    if (page * Number(body.limit) >= body.total) return { rows, next: null };
    page++;
    if (rows.length >= 12 || (!localFilter && rows.length)) break;
  }
  return { rows, next: page };
}
