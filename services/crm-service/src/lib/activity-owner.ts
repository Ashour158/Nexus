import type { createHttpClient } from '@nexus/service-utils';

/** Check the assignee against the tenant directory, using the caller's authorization. */
export async function isActiveActivityOwner(
  auth: ReturnType<typeof createHttpClient>, tenantId: string, target: string, token: string,
): Promise<boolean> {
  // A rep can verify one active colleague, without users:read or admin access.
  const result = await auth.get<{success:boolean;data?:{data?:{id:string;tenantId?:string;isActive:boolean}[]}}>(
    '/api/v1/me/directory?userId=' + encodeURIComponent(target) + '&limit=1&forTask=true', { authorization: token }
  ).catch(() => null);
  return !!tenantId && result?.success === true && result.data?.data?.some(row=>row.id===target && (row.tenantId===undefined || row.tenantId===tenantId) && row.isActive===true) === true;
}
