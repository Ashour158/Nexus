import type { Activity, Deal, Stage } from '@nexus/shared-types';
import type { UserRef } from '@/hooks/use-users';
import { cairoDay, pending } from '@/components/dashboard/sales-model';
import { parseDecimal } from '@/lib/format';

export type RegisterDeal = Deal & {
  accountName?: string;
  account?: { name?: string };
  ownerName?: string;
  stage?: Stage;
  nextStep?: string;
};

export type RegisterSort = 'updatedAt' | 'amount' | 'expectedCloseDate';
export type StatusFilter = Deal['status'] | '';
export const statusOptions = { OPEN: 'Open', WON: 'Closed won', LOST: 'Closed lost', DORMANT: 'Dormant' };

export function userName(user: UserRef) {
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email;
}

export function nextSteps(activities: Activity[]) {
  const byDeal = new Map<string, Activity>();
  for (const activity of activities) {
    if (!activity.dealId || !activity.subject || !pending(activity)) continue;
    const prev = byDeal.get(activity.dealId);
    if (!prev || (activity.dueDate ?? 'z') < (prev.dueDate ?? 'z')) byDeal.set(activity.dealId, activity);
  }
  return byDeal;
}

export function registerRecord(
  deal: RegisterDeal, accounts: Map<string, string>, owners: UserRef[], steps: Map<string, Activity>,
) {
  const owner = owners.find(o => o.id === deal.ownerId);
  const customStep = deal.customFields?.nextStep;
  return {
    ...deal,
    company: deal.accountName || deal.account?.name || accounts.get(deal.accountId) || '',
    rep: owner ? userName(owner) : deal.ownerName || '',
    step: deal.nextStep || (typeof customStep === 'string' && customStep) || steps.get(deal.id)?.subject || '',
  };
}

export type RegisterRecord = ReturnType<typeof registerRecord>;

type CloseFields=Pick<Deal,'expectedCloseDate'>&Partial<Pick<Deal,'status'|'actualCloseDate'>>;
export function closeDateFor(deal:CloseFields){
 return deal.status==='WON'||deal.status==='LOST'?deal.actualCloseDate??null:deal.expectedCloseDate;
}
export function matchesCloseDate(deal: CloseFields, from: string, to: string, missing: boolean) {
  const date = closeDateFor(deal)?.slice(0, 10);
  if (missing) return !date;
  if (!from && !to) return true;
  return Boolean(date && (!from || from <= date) && (!to || date <= to));
}

export function sortDeals(rows: Deal[], key: RegisterSort, ascending: boolean) {
  return rows.slice().sort((a, b) => {
    if(key==='expectedCloseDate'){const x=closeDateFor(a),y=closeDateFor(b);return x&&y?x.localeCompare(y)*(ascending?1:-1): Number(!x)-Number(!y);}
    const diff = key === 'amount' ? parseDecimal(a.amount) - parseDecimal(b.amount) : String(a[key]).localeCompare(String(b[key]));
    return ascending ? diff : -diff;
  });
}

export function closeLabel(value: string | null, open: boolean, today = cairoDay(new Date())) {
  const date = value && new Date(value.slice(0, 10) + 'T00:00:00Z');
  if (!date || Number.isNaN(date.getTime())) return { text: '—', late: 0 };
  const start = Date.parse(today);
  return {
    text: date.toLocaleDateString('en-GB', {
      day: 'numeric', month: 'short', year: value?.slice(0, 4) === today.slice(0, 4) ? undefined : 'numeric', timeZone: 'UTC',
    }),
    late: open ? Math.max(0, (start - date.getTime()) / 86_400_000) : 0,
  };
}
