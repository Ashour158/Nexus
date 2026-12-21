import type { createHttpClient } from '@nexus/service-utils';

/** Check the assignee against the tenant directory, using the caller's authorization. */
export async function isActiveActivityOwner(
  auth: ReturnType<typeof createHttpClient>, tenantId: string, target: string, token: string,
): Promise<boolean> {
  const owner = await auth.get<{
    success: boolean; data?: { id: string; tenantId: string; isActive: boolean };
  }>('/api/v1/users/' + encodeURIComponent(target), { authorization: token }).catch(() => null);
  return owner?.success === true && owner.data?.id === target && owner.data.tenantId === tenantId &&
    owner.data.isActive === true;
}
