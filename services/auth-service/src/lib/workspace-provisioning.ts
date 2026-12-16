/**
 * Fill a brand-new workspace, and never fail a signup doing it.
 *
 * auth-service creates the tenant row, its role catalogue and the first admin,
 * then asks crm-service to give that tenant a pipeline, its stages and the tagged
 * sample records. Without this a new customer signs up into an empty shell.
 *
 * THREE RULES, in order of importance:
 *   1. It never throws and never changes the signup outcome. A CRM that cannot
 *      create a pipeline must not cost a customer their account, so the call is
 *      time-bounded and every failure is swallowed here.
 *   2. A failure is logged with the tenant id, because the tenant is then in the
 *      state it would have been in anyway (usable, empty) and somebody has to be
 *      able to find it: grep the log for "[workspace-provision]" on deploy night.
 *      The user-facing stand-in is the onboarding checklist's first step,
 *      "Create your first pipeline", which the new admin sees regardless.
 *   3. It is safe to retry. crm-service converges: a second call for the same
 *      tenant adds whatever the first one did not reach and duplicates nothing.
 *
 * The tenant id is passed, not inherited, because at signup there is no session
 * yet; crm-service refuses a request whose body and header disagree.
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
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

function crmBaseUrl(): string {
  return (process.env.CRM_SERVICE_URL ?? 'http://localhost:3001').replace(/\/+$/, '');
}

function logFailure(tenantId: string, reason: string): void {
  // eslint-disable-next-line no-console
  console.error(
    `[workspace-provision] tenant ${tenantId} was NOT provisioned: ${reason}. ` +
      'The workspace is usable but empty; the onboarding checklist first-pipeline step is the stand-in.'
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
