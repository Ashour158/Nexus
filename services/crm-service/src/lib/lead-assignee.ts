// Tenant binding is derived by Auth from the caller's own bearer. Do not trust
// a requested tenant or a stale copy of the identity in the CRM database.
export async function eligibleLeadOwner(ownerId: string, actor: string, bearer?: string, purpose: 'forLead' | 'forTask' | 'forDeal' = 'forLead') {
  if (ownerId === actor) return true;
  if (!bearer) return false;
  try {
    const url = new URL('/api/v1/me/directory', process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000');
    url.searchParams.set(purpose, 'true');
    url.searchParams.set('userId', ownerId);
    url.searchParams.set('limit', '1');
    const response = await fetch(url, {
      headers: { authorization: bearer }, signal: AbortSignal.timeout(3500), redirect: 'error',
    });
    if (!response.ok) return false;
    const result = await response.json() as {success?:boolean;data?:{data?:Array<{id:string;isActive:boolean}>}};
    return result.success === true && result.data?.data?.some(row => row.id === ownerId && row.isActive === true) === true;
  } catch {
    return false;
  }
}
