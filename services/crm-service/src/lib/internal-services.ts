import { callInternalService } from '@nexus/service-utils';

/**
 * Where the services crm calls internally live.
 *
 * One reader per base URL, so a base URL typo cannot differ between call sites
 * and every internal call in this service resolves the same way.
 */
export function dataServiceBaseUrl(): string {
  return (process.env.DATA_SERVICE_URL ?? 'http://data-service:3015').replace(/\/$/, '');
}

export type RecycleFileInput = {
  /** The tenant that owns the record. Comes from the request's actor, never a body. */
  tenantId: string;
  module: string;
  recordId: string;
  recordSnapshot: Record<string, unknown>;
  deletedBy: string;
};

/**
 * Files an archived record in data-service's recycle bin.
 *
 * This used to POST `/api/v1/recycle` with `Authorization: Bearer
 * ${INTERNAL_SERVICE_TOKEN}`. That route is a user route, the shared secret is
 * not a JWT, and the call was 401'd on every archive - which the caller
 * swallowed, so the archive reported success with no bin row behind it.
 *
 * The tenant travels in `x-tenant-id`, not in the body: a bin row filed under
 * the wrong tenant is a record the right tenant can never recover.
 */
export async function fileRecycleItem(input: RecycleFileInput): Promise<void> {
  await callInternalService({
    service: 'data-service',
    baseUrl: dataServiceBaseUrl(),
    path: '/api/v1/internal/recycle',
    method: 'POST',
    tenantId: input.tenantId,
    body: {
      module: input.module,
      recordId: input.recordId,
      recordSnapshot: input.recordSnapshot,
      deletedBy: input.deletedBy,
    },
  });
}
