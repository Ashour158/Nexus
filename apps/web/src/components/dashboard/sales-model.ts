import type { Activity, Deal, Pipeline } from '@nexus/shared-types';
import { parseDecimal } from '@/lib/format';

// Timestamps are instants. A deal's date input, however, stores a calendar
// date at UTC midnight and must round trip unchanged through the register.
export const CAIRO = 'Africa/Cairo';
const dayFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: CAIRO, year: 'numeric', month: '2-digit', day: '2-digit',
});
const shortDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const numbers = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 });

export const amount = (n: number) => numbers.format(n);
export const total = (records: Deal[]) => records.reduce((sum, d) => sum + parseDecimal(d.amount), 0);
export const dealCount = (count: number) => `${count} ${count === 1 ? 'deal' : 'deals'}`;
export const closeDay = (deal: Deal) => deal.expectedCloseDate?.slice(0, 10) || '';
export const dateLabel = (day: string) => day ? shortDate.format(new Date(day)) : 'No date';
export const cairoDay = (instant: Date) => dayFormatter.format(instant);
// Deals belong to the sales calendar shared by the whole workspace.
// Personal tasks and meetings still use their own due instants.
export function salesDay(instant: Date, timeZone = 'UTC') {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(instant);
}
export const dueDay = (a: Activity, timeZone = 'UTC') => a.dueDate
  ? a.dueDate.length === 10 ? a.dueDate : salesDay(new Date(a.dueDate), timeZone) : '';
export const isComplete = (a: Activity) => ['COMPLETED', 'DONE'].includes(a.status);
export const pending = (a: Activity) => !isComplete(a) && a.status !== 'CANCELLED';
export const compareDates = (a: string | null, b: string | null) => (a || '9999').localeCompare(b || '9999');
const dayMs = 86_400_000;

export function offset(day: string, days: number) {
  return new Date(Date.parse(day) + days * dayMs).toISOString().slice(0, 10);
}

export function closeWarning(day: string, today: string, workingDays: number[] = [1,2,3,4,5]) {
  if (!day) return '';
  if (day < today) {
    const days = Math.round((Date.parse(today) - Date.parse(day)) / dayMs);
    return `${days} ${days === 1 ? 'day' : 'days'} past close`;
  }
  if (day === today) return 'Closes today';
  if (day === offset(today, 1)) return 'Closes tomorrow';
  if (!workingDays.includes(new Date(day).getUTCDay())) return 'Weekend close';
  return '';
}

export interface Period {
  id: 'overdue' | 'week' | 'next' | 'later' | 'missing';
  name: string;
  title: string;
  detail: string;
  from?: string;
  to?: string;
}

export function closePeriods(today: string): Period[] {
  const end = offset(today, 6 - new Date(today).getUTCDay());
  const nextEnd = offset(end, 7);
  const range = (from: string, to: string) => from === to ? dateLabel(to) : `${dateLabel(from)} – ${dateLabel(to)}`;
  return [
    { id: 'overdue', name: 'Overdue', title: 'Past close date', detail: 'Before ' + dateLabel(today), to: offset(today, -1) },
    { id: 'week', name: 'This week', title: 'Closing this week', detail: range(today, end), from: today, to: end },
    { id: 'next', name: 'Next week', title: 'Closing next week', detail: range(offset(end, 1), nextEnd), from: offset(end, 1), to: nextEnd },
    { id: 'later', name: 'Later', title: 'Closing later', detail: 'From ' + dateLabel(offset(nextEnd, 1)), from: offset(nextEnd, 1) },
    { id: 'missing', name: 'No date', title: 'Missing a close date', detail: 'Unscheduled' },
  ];
}

export function inPeriod(d: Deal, p: Period) {
  const day = closeDay(d);
  if (p.id === 'missing') return !day;
  return !!day && (!p.from || day >= p.from) && (!p.to || day <= p.to);
}

export function registerUrl(currency: string, ownerId = '', stageId = '', period?: Period) {
  const params = new URLSearchParams({ status: 'OPEN', currency });
  if (ownerId) params.set('ownerId', ownerId);
  if (stageId) params.set('stageId', stageId);
  if (period?.from) params.set('closeFrom', period.from);
  if (period?.to) params.set('closeTo', period.to);
  if (period?.id === 'missing') params.set('closeMissing', '1');
  return '/deals?' + params.toString();
}

export type SalesDeal = Deal & {
  accountName?: string;
  account?: { name: string };
  ownerName?: string;
  stage?: { name: string; order?: number; color?: string };
  nextStep?: string;
};

export const companyName = (deal: SalesDeal) => deal.accountName || deal.account?.name || deal.name;

export function stageInfo(deals: SalesDeal[], pipelines: Pipeline[]) {
  const stages = new Map<string, { name: string; order: number; color?: string }>();
  for (const pipeline of pipelines) {
    for (const stage of pipeline.stages ?? []) {
      stages.set(stage.id, { name: stage.name, color: stage.color, order: stage.order ?? stage.position ?? 0 });
    }
  }
  for (const deal of deals) {
    if (!stages.has(deal.stageId)) {
      stages.set(deal.stageId, { name: deal.stage?.name || 'Unspecified', color: deal.stage?.color, order: deal.stage?.order ?? 0 });
    }
  }
  return stages;
}

export type StageMap = ReturnType<typeof stageInfo>;
