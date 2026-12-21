import type { ApiClient } from '../api';
import type { BookEntry, BookKind, Stage } from './queue';
import type { Scope } from './model';

type AssignedRow = {
  id: string; tenantId?: string; ownerId: string; firstName?: string; lastName?: string;
  name?: string; status?: string; updatedAt?: string; deletedAt?: string; stageId?: string;
  pipelineId?: string; expectedCloseDate?: string | null;
};
export type PipelineStage = Stage & { isWon?: boolean; isLost?: boolean; deletedAt?: string };
type Pipeline = { id: string; tenantId?: string; stages: PipelineStage[] };

export function openStages(stages: PipelineStage[]) {
  return stages.filter(stage => !stage.deletedAt && !stage.isWon && !stage.isLost && stage.id && stage.name)
    .map(({ id, name }) => ({ id, name }));
}

export async function loadAssigned(api: ApiClient, scope: Scope, kind: BookKind, priority: string[] = []): Promise<BookEntry[]> {
  const limit = 100;
  type Page = { success: boolean; data: { data: AssignedRow[]; totalPages?: number; total?: number; hasNextPage?: boolean } };
  const path = '/api/v1/' + kind + 's?limit=' + limit + '&ownerId=' + encodeURIComponent(scope.userId) +
    (kind === 'deal' ? '&status=OPEN' : '');
  const [response, pipelines] = await Promise.all([
    api.get<Page>(path),
    kind === 'deal' ? api.get<{ data: Pipeline[] }>('/api/v1/pipelines').catch(() => null) : null,
  ]);
  const rows = response?.data?.data;
  if (!response?.success || !Array.isArray(rows)) throw new Error('Incomplete assignment list');
  const all = [...rows];
  let result = response;
  const wanted = new Set(priority);
  for (let page = 2; page <= 5 || (page <= 100 && wanted.size); page++) {
    for (const item of result.data.data) wanted.delete(item.id);
    if (page > 5 && !wanted.size) break;
    const more = result.data.hasNextPage ?? (result.data.totalPages !== undefined
      ? result.data.totalPages >= page : (result.data.total ?? 0) > all.length);
    if (!more) break;
    result = await api.get<Page>(path + '&page=' + page);
    if (!result.success || !Array.isArray(result.data?.data) || !result.data.data.length) {
      throw new Error('Incomplete assignment list');
    }
    all.push(...result.data.data);
  }
  const stages = new Map<string, Stage[]>();
  for (const pipeline of pipelines?.data ?? []) {
    if ((!pipeline.tenantId || pipeline.tenantId === scope.tenantId) && Array.isArray(pipeline.stages)) {
      stages.set(pipeline.id, openStages(pipeline.stages));
    }
  }
  const rank = new Map(priority.map((id, i) => [id, i]));
  const assigned = all.filter(row => !row.deletedAt && row.ownerId === scope.userId &&
    (!row.tenantId || row.tenantId === scope.tenantId) && (kind !== 'deal' || row.status === 'OPEN') &&
    (kind !== 'lead' || !['CONVERTED', 'UNQUALIFIED'].includes(row.status ?? '')))
    .sort((a,b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
    .slice(0, 500);
  if (new Set(assigned.map(r => r.id)).size !== assigned.length) throw new Error('Assignments changed during refresh');
  return assigned.map(row => ({
      id: row.id, version: row.updatedAt,
      name: (kind === 'contact' || kind === 'lead' ? [row.firstName, row.lastName].filter(Boolean).join(' ') : row.name) || 'Untitled',
      ...(kind === 'deal' && { pipelineId: row.pipelineId, stageId: row.stageId,
        expectedCloseDate: row.expectedCloseDate, stages: stages.get(row.pipelineId ?? '') }),
    }));
}
