// One tenant per invocation. Run under a write freeze after the outbox drains.
// GET checks the source triggers, reporting schema and full six-register scan.
// Only --repair issues a POST. Never print tokens, remote response text or records.
import { pathToFileURL } from 'node:url';

const books = ['deals', 'leads', 'quotes', 'invoices', 'contacts', 'orders'];
const count = n => Number.isSafeInteger(n) && n >= 0;
export function inspect(body, tenant, post = false) {
  const row = body?.data;
  if (body?.success !== true || row?.tenantId !== tenant || row.revision !== 3 ||
      row.stalled !== false || !books.every(key => count(row.books?.[key])) ||
      ![row.checked, row.repaired, row.mismatches, row.dealMismatches].every(count) ||
      row.checked !== books.reduce((total, key) => total + row.books[key], 0) ||
      row.checked < row.mismatches + row.repaired || row.dealMismatches || (!post && row.repaired)) {
    throw Error('Reporting preflight failed. Check tenant, schema version, deal baseline and outbox.');
  }
  for (const key of ['contacts', 'orders']) {
    const totals = row.coverage?.[key];
    if (!count(totals?.source) || !count(totals?.projected) ||
        (key === 'orders' ? totals.source !== row.books[key] : totals.source > row.books[key]) ||
        (!row.mismatches && totals.source !== totals.projected)) {
      throw Error('Reporting identity coverage failed');
    }
  }
  return row;
}

export async function cutover(read, tenant, repair) {
  const before = inspect(await read('GET'), tenant);
  const after = before.mismatches && repair ? inspect(await read('POST'), tenant, true) : before;
  if (after.mismatches) throw Error('Unresolved reporting mismatches. Repair and verify before traffic.');
  for (let i = 0; i < 2; i++) {
    const verify = inspect(await read('GET'), tenant);
    if (verify.mismatches || books.some(k => verify.books[k] !== before.books[k] || verify.coverage[k]?.source !== before.coverage[k]?.source)) {
      throw Error('Verification drift. Keep traffic paused and repeat the full scan.');
    }
  }
  return { checked: before.checked, repaired: after.repaired, books: before.books, coverage: after.coverage, verified: true };
}

async function main() {
  const { ANALYTICS_ORIGIN, ANALYTICS_TOKEN, CRM_TENANT_ID } = process.env;
  const origin = new URL(ANALYTICS_ORIGIN);
  const flags = process.argv.slice(2);
  if (origin.origin !== ANALYTICS_ORIGIN || origin.protocol !== 'https:' || !ANALYTICS_TOKEN ||
    !CRM_TENANT_ID || !/^[\w-]{1,128}$/.test(CRM_TENANT_ID) || flags.length > 1 ||
    (flags.length && flags[0] !== '--repair')) throw Error('Invalid reporting gate configuration');
  const result = await cutover(async method => {
    const res = await fetch(new URL('/api/v1/analytics/admin/ledgers', origin), {
      method, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(60000),
      headers: { Authorization: 'Bearer ' + ANALYTICS_TOKEN, 'x-tenant-id': CRM_TENANT_ID,
        ...(method === 'POST' && { 'x-confirm-reconciliation': 'ledgers' }) },
    });
    if (!res.ok) throw Error('Reporting check HTTP ' + res.status);
    return res.json();
  }, CRM_TENANT_ID, flags[0] === '--repair');
  console.log(JSON.stringify(result));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof TypeError || error instanceof SyntaxError ? 'Reporting connection or response failed' : error.message);
    process.exitCode = 1;
  });
}
