import type { ApiClient } from '../api';
import type { Scope } from './model';
import type { BookKind } from './queue';

export type Visit = {
  id: string; at: number; title: string; kind?: BookKind; target?: string;
};
type Meeting = { id: string; subject: string; ownerId: string; tenantId?: string; startDate?: string;
  dueDate?: string; leadId?: string; accountId?: string; contactId?: string; dealId?: string; deletedAt?: string; status: string; type: string };

export async function loadVisits(api: ApiClient, scope: Scope, now = Date.now()) {
  const visits = new Map<string, Visit>();
  const path = '/api/v1/activities?type=MEETING&status=PLANNED&limit=100&ownerId=' + encodeURIComponent(scope.userId) +
    '&calendar=true&dueAfter=' + encodeURIComponent(new Date(now).toISOString()) +
    '&dueBefore=' + encodeURIComponent(new Date(now + 86400000).toISOString());
  for (let page = 1; ; page++) {
    const result = await api.get<{ success: boolean; data: {
      data: Meeting[]; total?: number; hasNextPage?: boolean; totalPages?: number;
    } }>(path + '&page=' + page);
    const data = result?.data;
    if (!result?.success || !Array.isArray(data?.data) || (page > 1 && !data.data.length)) throw Error('Incomplete meeting list');
    for (const row of data.data) {
      if (row.ownerId !== scope.userId || (row.tenantId && row.tenantId !== scope.tenantId) ||
          row.type !== 'MEETING' || row.deletedAt || row.status !== 'PLANNED') continue;
      const at = Date.parse(row.startDate || row.dueDate || '');
      if (!Number.isFinite(at) || at < now || at > now + 86400000) continue;
      if (visits.has(row.id)) throw Error('Meeting list changed during refresh');
      const kind = row.dealId ? 'deal' : row.contactId ? 'contact' : row.accountId ? 'account' : row.leadId ? 'lead' : undefined;
      visits.set(row.id, { id: row.id, title: row.subject, at, kind, target: row.dealId || row.contactId || row.accountId || row.leadId });
    }
    if (!(data.hasNextPage ?? (data.totalPages !== undefined ? data.totalPages > page : (data.total ?? 0) > page * 100))) break;
    if (page >= 100) throw Error('Check the full meeting list online');
  }
  return [...visits.values()].sort((a,b) => a.at - b.at);
}
