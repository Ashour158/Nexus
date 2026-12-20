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

export async function loadAssigned(api: ApiClient, scope: Scope, kind: BookKind): Promise<BookEntry[]> {
  const limit = kind === 'contact' ? 12 : 100;
  const path = '/api/v1/' + kind + 's?limit=' + limit + '&ownerId=' + encodeURIComponent(scope.userId) +
    (kind === 'deal' ? '&status=OPEN' : '');
  const [response, pipelines] = await Promise.all([
    api.get<{ success: boolean; data: { data: AssignedRow[] } }>(path),
    kind === 'deal' ? api.get<{ data: Pipeline[] }>('/api/v1/pipelines').catch(() => null) : null,
  ]);
  const rows = response?.data?.data;
  if (!response?.success || !Array.isArray(rows)) throw new Error('Incomplete assignment list');
  const stages = new Map<string, Stage[]>();
  for (const pipeline of pipelines?.data ?? []) {
    if ((!pipeline.tenantId || pipeline.tenantId === scope.tenantId) && Array.isArray(pipeline.stages)) {
      stages.set(pipeline.id, openStages(pipeline.stages));
    }
  }
  return rows.filter(row => !row.deletedAt && row.ownerId === scope.userId &&
    (!row.tenantId || row.tenantId === scope.tenantId) && (kind !== 'deal' || row.status === 'OPEN'))
    .slice(0, limit).map(row => ({
      id: row.id, version: row.updatedAt,
      name: (kind === 'contact' ? [row.firstName, row.lastName].filter(Boolean).join(' ') : row.name) || 'Untitled',
      ...(kind === 'deal' && { pipelineId: row.pipelineId, stageId: row.stageId,
        expectedCloseDate: row.expectedCloseDate, stages: stages.get(row.pipelineId ?? '') }),
    }));
}
