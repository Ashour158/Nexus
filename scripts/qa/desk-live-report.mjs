// Read-only paired release gate. Use an existing least-privilege session in a secret store.
import { pathToFileURL } from 'node:url';

export function inspect(data, now = Date.now(), horizon = 7 * 86400000) {
  if (!data?.connected) throw Error('account not linked');
  const expiry = Date.parse(data.expiresAt);
  const peer = Date.parse(data.deskExpiresAt);
  if (!Number.isFinite(peer)) throw Error('Desk has not attested its expiry');
  if (!(expiry <= peer && expiry > now + horizon)) throw Error('renew both grants and roster policies');
  if (!(Math.abs(now - Date.parse(data.asOf)) < 120000)) throw Error('stale Desk summary');
  const rows = data.priorities;
  if (!Array.isArray(rows) || !Number.isSafeInteger(data.total) || data.total < 0 ||
    rows.some(r => !r.priority || !Number.isSafeInteger(r.count) || r.count <= 0) ||
    new Set(rows.map(r => r.priority)).size !== rows.length ||
    rows.reduce((n, r) => n + r.count, 0) !== data.total) throw Error('priority count mismatch');
  if (!Array.isArray(data.cases) || data.cases.length !== Math.min(10, data.total) ||
    data.cases.some(c => !rows.some(r => r.priority === c.priority))) throw Error('case sample mismatch');
  return { cases: data.total, checkedAt: data.asOf, renewableBefore: data.expiresAt };
}

async function main() {
  const { CRM_ORIGIN, CRM_TOKEN, CRM_ACCOUNT_ID, CRM_CONTACT_ID } = process.env;
  const origin = new URL(CRM_ORIGIN);
  if (origin.origin !== CRM_ORIGIN || origin.protocol !== 'https:' || !CRM_TOKEN ||
    ![CRM_ACCOUNT_ID, CRM_CONTACT_ID].every(id => id && /^[\w-]{1,128}$/.test(id))) throw Error('check probe configuration');
  const url = new URL('/api/v1/accounts/' + CRM_ACCOUNT_ID + '/desk', origin);
  url.searchParams.set('contactId', CRM_CONTACT_ID);
  const response = await fetch(url, { redirect: 'error', cache: 'no-store',
    headers: { Authorization: 'Bearer ' + CRM_TOKEN }, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw Error('paired summary HTTP ' + response.status);
  console.log(JSON.stringify(inspect((await response.json()).data)));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error instanceof TypeError ? 'connection or configuration failure' : error.message); process.exitCode = 1; });
}
