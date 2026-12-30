import { Decimal } from 'decimal.js';
import type { Invoice } from '@/hooks/use-invoices';
import type { Campaign } from '@/hooks/use-campaigns';
import type { DeadlineTicket } from '@/hooks/use-tickets';
import type { SalesDeal } from './sales-model';

type Link = [label: string, path: string, permission: string];
interface Workspace { title: string; source: 'tickets' | 'campaigns' | 'invoices' | 'deals' | 'users' | 'none'; links: Link[] }

const approvals: Link = ['Approvals', '/approvals', 'approvals:read'];
const sales: Link = ['Sales dashboard', '/dashboard/sales', 'deals:read'];
const analytics: Link = ['Analytics', '/analytics', 'analytics:read'];
const accounts: Link = ['Companies', '/accounts', 'accounts:read'];
const quotes: Link = ['Quotes', '/quotes', 'quotes:read'];
const users: Link = ['Users', '/settings/users', 'users:read'];
const tasks: Link = ['My tasks', '/tasks', 'activities:read'];
const pipeline: Link = ['Pipeline', '/pipeline', 'deals:read'];

export const workspaces = {
  SUPER_ADMIN: { title: 'Company operations', source: 'deals', links: [
    ['Company', '/settings/company', 'settings:read'], ['Pipelines', '/settings/company/pipelines', 'settings:update'],
    users, ['Executive summary', '/dashboard/executive', 'deals:read'], sales, analytics,
  ] },
  ADMIN: { title: 'Workspace administration', source: 'users', links: [
    users, ['Roles', '/settings/roles', 'roles:read'], ['Data quality', '/settings/data-quality', 'settings:read'],
    ['Audit log', '/settings/audit', 'audit:read'], sales,
  ] },
  SALES_MANAGER: { title: 'Sales management', source: 'deals', links: [
    sales, approvals, pipeline, ['Forecast', '/forecast', 'deals:read'], quotes, analytics,
  ] },
  SALES_REP: { title: 'Personal sales', source: 'deals', links: [
    tasks, approvals, ['Leads', '/leads', 'leads:read'], pipeline, quotes, sales,
  ] },
  FINANCE: { title: 'Finance', source: 'invoices', links: [
    approvals, ['Invoices', '/invoices', 'invoices:read'], quotes, ['Contracts', '/contracts', 'contracts:read'],
    ['Products', '/products', 'products:read'], ['Commission', '/commission', 'commission:read'],
  ] },
  CUSTOMER_SUCCESS: { title: 'Customer success', source: 'tickets', links: [
    ['Tickets', '/tickets', 'tickets:read'], accounts, ['Contacts', '/contacts', 'contacts:read'],
    ['Knowledge', '/knowledge', 'knowledge:read'], tasks,
  ] },
  MARKETING: { title: 'Marketing', source: 'campaigns', links: [
    ['Campaigns', '/campaigns', 'campaigns:read'], ['Segments', '/campaigns/segments', 'campaigns:read'],
    ['Journeys', '/campaigns/journeys', 'campaigns:read'], ['Attribution', '/campaigns/attribution', 'campaigns:read'],
    ['Leads', '/leads', 'leads:read'],
  ] },
  READ_ONLY: { title: 'Business overview', source: 'deals', links: [
    analytics, accounts, ['Deals', '/deals', 'deals:read'], quotes,
  ] },
  CUSTOM: { title: 'My workspace', source: 'none', links: [tasks, accounts, pipeline, analytics] },
} satisfies Record<string, Workspace>;

export type WorkspaceKey = keyof typeof workspaces;
export function assigned(roles: string[]): WorkspaceKey[] {
  const keys = (Object.keys(workspaces) as WorkspaceKey[]).filter(key => roles.includes(key));
  return keys.length ? keys : ['CUSTOM'];
}

export interface Priority {
  title: string;
  href: string;
  reason: string;
  action: string;
  rank: number;
  deadline?: number;
  detail?: string;
}

const day = 86400000;
const date = (value?: string | null) => value && Number.isFinite(Date.parse(value)) ? Date.parse(value) : undefined;
function due(label: string, deadline: number | undefined, now: number) {
  if (deadline === undefined) return label;
  const hours = Math.ceil(Math.abs(deadline - now) / 3600000);
  return label + ' · ' + (hours >= 48 ? Math.ceil(hours / 24) + 'd' : hours + 'h') + (deadline < now ? ' late' : ' left');
}
export function order(a: Priority, b: Priority) {
  return b.rank - a.rank || (a.deadline ?? Infinity) - (b.deadline ?? Infinity) || a.title.localeCompare(b.title);
}

export function support(rows: DeadlineTicket[], now: number): Priority[] {
  return rows.filter(t => !['CLOSED','RESOLVED'].includes(t.status)).map(t => {
    if (t.slaPausedAt) return { title: t.subject, href: '/tickets/' + t.id, rank: 1,
      reason: 'SLA paused', action: t.status === 'PENDING' ? 'Waiting for the customer' : 'Review hold' };
    const reply = t.firstRespondedAt ? undefined : date(t.firstResponseDueAt);
    const resolve = date(t.resolutionDueAt);
    const first = reply !== undefined && (resolve === undefined || reply <= resolve);
    const deadline = first ? reply : resolve;
    const rank = deadline !== undefined && deadline < now ? 4 :
      !t.assigneeId || t.priority === 'URGENT' || (deadline !== undefined && deadline <= now + 3600000) ? 3 :
      t.priority === 'HIGH' ? 2 : 1;
    return { title: t.subject, href: '/tickets/' + t.id, deadline, rank: t.urgency ?? rank,
      reason: due(t.priority + (first ? ' · First response' : resolve ? ' · Resolution' : ''), deadline, now),
      action: !t.assigneeId ? 'Assign an owner' : first ? 'Send a first response' : 'Review the resolution plan' };
  });
}

export function collectionBook(rows: Invoice[], today: string) {
  const items = receivables(rows, today);
  const overdue = new Set(items.filter(r => r.rank === 4).map(r => r.href));
  const totals = new Map<string, Decimal>();
  for (const item of rows) {
    if (!overdue.has('/invoices/' + item.id)) continue;
    const amount = item.outstandingAmount;
    if (!amount || !item.currency) return { items, overdue: overdue.size, totals: null };
    totals.set(item.currency, (totals.get(item.currency) ?? new Decimal(0)).plus(amount));
  }
  return { items, overdue: overdue.size, totals: Array.from(totals, ([code, amount]) => code + ' ' + amount.toFixed()).sort() };
}

export function receivables(rows: Invoice[], today: string): Priority[] {
  return rows.filter(r => ['SENT','PARTIAL','OVERDUE'].includes(r.status) && !(Number(r.outstandingAmount) <= 0)).map(r => {
    const deadline = date(r.dueDate?.slice(0,10));
    const days = deadline === undefined ? undefined : (deadline - Date.parse(today)) / day;
    const late = r.status === 'OVERDUE' || (days !== undefined && days < 0);
    return { title: r.invoiceNumber, href: '/invoices/' + r.id, deadline,
      reason: (r.status === 'SENT' ? 'Issued' : r.status) + (days === undefined ? ' · No due date' : days < 0 ? ' · ' + -days + 'd past due' : ' · Due ' + r.dueDate?.slice(0,10)),
      action: late ? 'Check payments before following up' : days === undefined ? 'Verify payment terms' : 'Confirm the payment schedule',
      rank: late ? 4 : days === undefined ? 2 : days <= 3 ? 3 : 1 };
  });
}

export function launches(rows: Campaign[], now: number): Priority[] {
  return rows.filter(r => !['COMPLETED','ARCHIVED'].includes(r.status)).map(r => {
    const deadline = r.status === 'SCHEDULED' ? date(r.scheduledAt) : undefined;
    const missed = deadline !== undefined && deadline < now;
    const empty = r.memberCount === 0;
    return { title: r.name, href: '/campaigns/' + r.id, deadline,
      reason: due(r.status + (empty ? ' · Empty audience' : ''), deadline, now),
      action: missed ? 'Check launch history before retrying' : empty ? 'Review the target segment' :
        r.status === 'RUNNING' ? 'Check delivery and engagement' : 'Verify audience and content',
      rank: missed ? 4 : empty || (deadline !== undefined && deadline <= now + day) ? 3 : r.status === 'PAUSED' ? 2 : 1 };
  });
}

type Projection = SalesDeal & { aiWinProbability?: number | null; aiScoredAt?: string | null; aiLowData?: boolean };

export function opportunities(rows: Projection[], today: string, now: number, role: WorkspaceKey, owner: string): Priority[] {
  return rows.filter(r => r.status === 'OPEN' && (role !== 'SALES_REP' || owner === r.ownerId)).map(r => {
    const deadline = date(r.expectedCloseDate?.slice(0,10));
    const recorded = date(r.aiScoredAt);
    const model = r.aiWinProbability;
    const reliable = recorded !== undefined && recorded <= now && now - recorded <= 7 * day &&
      r.aiLowData === false && typeof model === 'number' && model >= 0 && model <= 1;
    const estimate = reliable ? Math.round(model * 100) : undefined;
    const gap = estimate !== undefined && typeof r.probability === 'number' && r.probability - estimate >= 20;
    const days = deadline === undefined ? undefined : (deadline - Date.parse(today)) / day;
    const late = days !== undefined && days < 0;
    const soon = days !== undefined && days <= 7;
    const risk = soon && (gap || (estimate !== undefined && estimate < 50) || !r.nextStep?.trim());
    const driver = late ? 'Past close date' : gap ? 'Forecast exceeds prediction by ' + (r.probability - estimate) + ' pts' :
      days === undefined ? 'No close date' : !r.nextStep?.trim() ? 'No next step' : 'Closes ' + r.expectedCloseDate?.slice(0,10);
    const value = r.amount != null && r.currency && Number.isFinite(Number(r.amount))
      ? r.currency + ' ' + Number(r.amount).toLocaleString(undefined,{maximumFractionDigits:3}) : '';
    const dateText = deadline !== undefined && !driver.startsWith('Closes ')
      ? new Date(deadline).toLocaleDateString(undefined,{dateStyle:'medium',timeZone:'UTC'}) : '';
    return { title: r.name, href: '/deals/' + r.id, deadline,
      detail:[dateText,value].filter(Boolean).join(' · '),
      reason: driver + (estimate !== undefined ? ' · ' + estimate + '% predicted win' : ''),
      action: role === 'READ_ONLY' ? 'View deal' : late ? 'Reconfirm the close date' :
        gap ? 'Review forecast assumptions' : days === undefined ? 'Agree a target date' :
        risk ? 'Confirm buyer commitment' : !r.nextStep?.trim() ? 'Schedule a follow-up' : r.nextStep,
      rank: late ? 4 : risk ? 3 : gap || days === undefined || soon || !r.nextStep?.trim() ? 2 : 1 };
  });
}
