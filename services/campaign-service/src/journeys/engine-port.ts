import { authorization } from '../caller.js';
/**
 * The workflow engine, as campaign-service sees it.
 *
 * A marketing journey does not run its own steps. campaign-service owns the
 * audience and the record of who was enrolled; workflow-service owns the
 * execution. This port is the only way the two talk, so there is exactly one
 * execution engine in the platform and a journey step is a workflow step.
 */
export interface EngineEnrollment {
  id: string;
  entityId: string;
  status: string;
  currentStepId?: string | null;
  error?: string | null;
}

export interface JourneyEnginePort {
  enroll(
    tenantId: string,
    workflowJourneyId: string,
    entityId: string,
    metadata?: Record<string, unknown>
  ): Promise<{ enrollmentId: string; created?: boolean; status?: string }>;
  listEnrollments(
    tenantId: string,
    workflowJourneyId: string,
    page: number,
    limit: number
  ): Promise<{ items: EngineEnrollment[]; total: number }>;
}

function baseUrl(): string {
  const url = process.env.WORKFLOW_SERVICE_URL;
  if (!url) throw new Error('WORKFLOW_SERVICE_URL is not set; a journey cannot be launched without the workflow engine');
  return url.replace(/\/$/, '');
}

function headers(tenantId: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: authorization(),
    'x-tenant-id': tenantId,
  };
}

function pickEntityId(row: any): string {
  return String(row?.contactId ?? row?.entityId ?? row?.id ?? '');
}

function enrollmentPath(id: string) {
  if (id.startsWith('cmd:')) {
    const commandId = id.slice(4);
    if (!/^c[a-z0-9]+$/.test(commandId)) throw new Error('Invalid command journey ID');
    return '/api/v1/command-center/journeys/' + commandId + '/campaign-enroll';
  }
  return '/api/v1/journeys/' + encodeURIComponent(id) + '/enroll';
}

export function createHttpJourneyEngine(): JourneyEnginePort {
  return {
    async enroll(tenantId, workflowJourneyId, entityId, metadata) {
      const response = await fetch(
        `${baseUrl()}${enrollmentPath(workflowJourneyId)}`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(10000), headers: headers(tenantId),
          body: JSON.stringify(workflowJourneyId.startsWith('cmd:') ? {entityId} : { contactId: entityId, metadata: metadata ?? {} }),
        }
      );
      if (!response.ok) {
        throw new Error(`workflow-service refused the enrollment (${response.status})`);
      }
      const body: any = await response.json().catch(() => ({}));
      const row = body?.data ?? {};
      if (!row.id) throw new Error('Workflow returned no enrollment reference.');
      return { enrollmentId: String(row.id), created: row.created, status: row.status };
    },

    async listEnrollments(tenantId, workflowJourneyId, page, limit) {
      const response = await fetch(
        `${baseUrl()}${enrollmentPath(workflowJourneyId)}ments?page=${page}&limit=${limit}`,
        { signal: AbortSignal.timeout(10000), headers: headers(tenantId) }
      );
      if (!response.ok) {
        throw new Error(`workflow-service refused the enrollment list (${response.status})`);
      }
      const body: any = await response.json().catch(() => ({}));
      const payload = body?.data ?? {};
      const rows: any[] = Array.isArray(payload) ? payload : payload.items ?? [];
      return {
        items: rows.map((r) => ({
          id: String(r.id ?? ''),
          entityId: pickEntityId(r),
          status: String(r.status ?? ''),
          currentStepId: r.currentStepId ?? null,
          error: r.error ?? null,
        })),
        total: Number(payload.pagination?.total ?? payload.total ?? rows.length),
      };
    },
  };
}
