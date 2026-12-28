// Read-only shadow reconciliation. No network, data writes or customer fields in output.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function reconcile(snapshot, now = Date.now()) {
  const { pairId, epoch, crmTenantId, deskTenantId, capturedAt, links, crm, desk, legacy, shadow } = snapshot;
  const issues = {};
  const fail = (code) => {
    issues[code] = (issues[code] ?? 0) + 1;
  };
  const valid = (s) => typeof s === 'string' && /^[\w-]{1,128}$/.test(s);
  if (
    ![pairId, crmTenantId, deskTenantId].every(valid) ||
    !Number.isSafeInteger(epoch) ||
    epoch < 1 ||
    ![links, crm, desk, legacy, shadow].every(Array.isArray)
  )
    throw new Error('Invalid export');
  const age = now - Date.parse(capturedAt);
  if (!Number.isFinite(age) || age < 0 || age > 900000) fail('stale_export');
  if (!links.length) fail('missing_links');
  const accounts = new Map(),
    requesters = new Set();
  for (const link of links) {
    if (
      !valid(link.accountId) ||
      !valid(link.requesterId) ||
      link.confirmed !== true ||
      accounts.has(link.accountId) ||
      requesters.has(link.requesterId)
    )
      fail('ambiguous_identity');
    accounts.set(link.accountId, link.requesterId);
    requesters.add(link.requesterId);
  }
  function index(rows, tenant, key) {
    const map = new Map();
    for (const row of rows) {
      if (row.tenantId !== tenant || row.pairId !== pairId || row.epoch !== epoch) fail('wrong_scope');
      if (!valid(row[key]) || map.has(row[key])) fail('invalid_or_duplicate_key');
      map.set(row[key], row);
    }
    return map;
  }
  const intents = index(crm, crmTenantId, 'intentId'),
    receipts = index(desk, deskTenantId, 'intentId');
  const tickets = new Set();
  for (const [id, row] of intents) {
    const peer = receipts.get(id);
    if (row.status !== 'CONFIRMED') fail('unconfirmed_intent');
    if (!peer) {
      fail('missing_receipt');
      continue;
    }
    if (
      !accounts.has(row.accountId) ||
      peer.accountId !== row.accountId ||
      accounts.get(row.accountId) !== peer.requesterId
    )
      fail('requester_mismatch');
    if (!valid(peer.ticketId) || peer.ticketId !== row.remoteId || tickets.has(peer.ticketId))
      fail('case_conflict');
    tickets.add(peer.ticketId);
  }
  for (const id of receipts.keys()) if (!intents.has(id)) fail('orphan_case');
  const source = index(legacy, crmTenantId, 'sourceId'),
    target = index(shadow, deskTenantId, 'sourceId');
  const totals = new Map();
  for (const [id, row] of source) {
    const copy = target.get(id);
    if (!copy) {
      fail('missing_history');
      continue;
    }
    if (
      !accounts.has(row.accountId) ||
      accounts.get(row.accountId) !== copy.requesterId ||
      copy.accountId !== row.accountId
    )
      fail('history_identity');
    if (copy.writer !== 'CRM' || copy.effects !== 0) fail('active_shadow');
    if (
      !/^\d{4}-\d{2}$/.test(row.period) ||
      !/^[A-Z]{3}$/.test(row.currency) ||
      !/^-?\d+$/.test(row.minorUnits) ||
      typeof row.minorUnits !== 'string' ||
      ![0, 2, 3].includes(row.scale) ||
      !valid(row.attributionVersion)
    ) {
      fail('invalid_amount');
      continue;
    }
    for (const key of ['historyDigest', 'attachmentDigest', 'visibilityDigest']) {
      if (!/^[a-f0-9]{64}$/.test(row[key]) || row[key] !== copy[key]) fail(key);
    }
    if (!(row.dueAt === null || Number.isFinite(Date.parse(row.dueAt)))) fail('missing_clock');
    for (const key of ['period', 'currency', 'minorUnits', 'scale', 'attributionVersion', 'dueAt']) {
      if (row[key] !== copy[key]) fail(key);
    }
    const group = [row.period, row.currency, row.scale, row.attributionVersion].join('/');
    totals.set(group, (totals.get(group) ?? 0n) + BigInt(row.minorUnits));
  }
  for (const id of target.keys()) if (!source.has(id)) fail('orphan_history');
  if (!source.size && !intents.size) fail('no_evidence');
  return {
    ok: !Object.keys(issues).length,
    issues,
    counts: {
      links: links.length,
      crm: crm.length,
      desk: desk.length,
      legacy: legacy.length,
      shadow: shadow.length,
    },
    minorTotals: Object.keys(issues).length
      ? null
      : Object.fromEntries([...totals].map(([k, v]) => [k, String(v)])),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = reconcile(JSON.parse(readFileSync(process.argv[2], 'utf8')));
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch {
    console.error('Cannot reconcile. Supply one valid, scoped JSON export.');
    process.exitCode = 2;
  }
}
