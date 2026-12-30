/** The caller gates session issuance on this bounded, idempotent CRM operation.
 * The default pipeline and samples are owned by CRM. CRM checks both tenant IDs.
 */
import { currentInternalServiceToken } from '@nexus/service-utils';

const DEFAULT_TIMEOUT_MS = 3000;

export interface ProvisionWorkspaceResult {
  ok: boolean;
  status?: number;
  error?: string;
}

function timeoutMs(): number {
  const raw = Number(process.env.NEXUS_PROVISION_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 10000) : DEFAULT_TIMEOUT_MS;
}

function crmBaseUrl(): string {
  return (process.env.CRM_SERVICE_URL ?? 'http://localhost:3001').replace(/\/+$/, '');
}

function logFailure(tenantId: string, reason: string): void {
  // eslint-disable-next-line no-console
  console.error(
    `[workspace-provision] tenant ${tenantId} was NOT provisioned: ${reason}. ` +
      'Workspace setup is pending. The owner can retry by signing in.'
  );
}

export async function provisionWorkspaceRecords(input: {
  tenantId: string;
  ownerId: string;
}): Promise<ProvisionWorkspaceResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  try {
    const res = await fetch(`${crmBaseUrl()}/api/v1/internal/workspace-provision`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-service-token': currentInternalServiceToken(),
        'x-tenant-id': input.tenantId,
      },
      // No spec: crm-service applies DEFAULT_WORKSPACE_SPEC. Keeping the default
      // there rather than here means one definition of what a new workspace gets.
      body: JSON.stringify({ tenantId: input.tenantId, ownerId: input.ownerId }),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      error?: { message?: string };
    };
    if (!res.ok || body.success !== true) {
      const reason = body?.error?.message ?? `HTTP ${res.status}`;
      logFailure(input.tenantId, reason);
      return { ok: false, status: res.status, error: reason };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logFailure(input.tenantId, controller.signal.aborted ? `timed out after ${timeoutMs()}ms` : reason);
    return { ok: false, error: reason };
  } finally {
    clearTimeout(timer);
  }
}
