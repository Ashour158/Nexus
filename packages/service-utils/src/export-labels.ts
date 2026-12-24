type Row = Record<string, unknown>;

type Lookup = 'user' | 'account' | 'deal';

// Resolve only the requested names through the caller's own list permissions.
// A restricted record must never be enriched by a privileged internal lookup.
export async function exportLabels(
  tenantId: string, authorization: string, kind: Lookup, ids: Iterable<unknown>,
) {
  const missing = new Set([...ids].filter((v): v is string => typeof v === 'string' && !!v));
  const labels = new Map<string, string>();
  if (!missing.size || !authorization) return labels;
  const users = kind === 'user';
  const root = users ? process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000'
    : process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001';
  const path = users ? '/me/directory' : '/' + kind + 's';
  const base = root.replace(/\/+$/, '').replace(/\/api\/v1$/, '') + '/api/v1' + path;
  const signal = AbortSignal.timeout(8000);
  for (let page = 1; page <= 1000 && missing.size; page++) {
    try {
      const response = await fetch(base + '?limit=100&page=' + page, {
        headers: { authorization, 'x-tenant-id': tenantId }, signal, redirect: 'error',
      });
      if (!response.ok) break;
      const body = await response.json() as { success?: boolean; data?: Row[] | { data?: Row[]; totalPages?: number }; totalPages?: number };
      const data = Array.isArray(body.data) ? body.data : body.data?.data;
      if (body.success === false || !Array.isArray(data) || !data.length) break;
      for (const row of data) {
        if (typeof row.id !== 'string' || !missing.has(row.id) || (row.tenantId && row.tenantId !== tenantId)) continue;
        const name = users ? [row.firstName, row.lastName].filter(v => typeof v === 'string').join(' ').trim() || row.name : row.name;
        if (typeof name === 'string' && name.trim()) labels.set(row.id, name.trim());
        missing.delete(row.id);
      }
      const pages = Array.isArray(body.data) ? body.totalPages : body.data?.totalPages ?? body.totalPages;
      if (pages ? page >= pages : data.length < 100) break;
    } catch { break; }
  }
  return labels;
}
