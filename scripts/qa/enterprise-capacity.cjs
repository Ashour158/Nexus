'use strict';
// Disposable internal Docker network only. No URLs, secrets, or IDs in output.
const fs = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');
const BASE = 'http://web:3000/bff/crm';
const N = 500, RAMP = 30000, WARM = 30000, STEADY = 300000, TIMEOUT = 10000;
const id = (type, n) => 'c449' + type + String(n).padStart(20, '0');
const output = data => console.log(JSON.stringify(data));
const now = () => performance.now();
const hist = () => ({ attempts: 0, errors: 0, statuses: {}, ms: [] });
const group = () => ({ read: hist(), write: hist(), dashboard: hist(), canary: hist() });
const prep = group(), run = group(), failures = {};
let current = 0, peak = 0, started = 0, finished = 0, startedSteady = 0;
let verified = 0, restored = 0, denied = 0, uncertain = 0, leaks = 0;
let stop = false, begin, steady, end, actions = 0, worstGap = 0;
const complete = new Set(), active = new Set();
const failed = name => { failures[name] = (failures[name] || 0) + 1; };
function check(ok, reason) {
  if (ok) return;
  failed(reason);
  if (reason === 'isolation') { leaks++; stop = true; }
  throw new Error('validation');
}
function sessions() {
  const rows = JSON.parse(fs.readFileSync('/tmp/sessions.json','utf8'));
  check(Array.isArray(rows) && rows.length === N, 'sessionCount');
  rows.sort((a,b) => a.i - b.i);
  for (const [index, s] of rows.entries()) {
    check(s.i === index + 1 && s.tenantId === id('t',s.i % 2 ? 1 : 2) && s.userId === id('u',s.i) &&
      /^c449a\d{20}$/.test(s.accountId) && /^c449v\d{20}$/.test(s.activityId) &&
      typeof s.accessToken === 'string' && s.accessToken.length > 20 && !/\s/.test(s.accessToken) &&
      Number.isFinite(s.exp) && s.exp * 1000 > Date.now() + RAMP + WARM + STEADY + 5 * TIMEOUT, 'sessionShapeOrExpiry');
  }
  for (const k of ['accessToken','accountId','activityId']) check(new Set(rows.map(s=>s[k])).size === N, 'duplicates');
  return rows;
}
const digest = metrics => Object.fromEntries(Object.entries(metrics).map(([kind,h])=>{
  const ordered = h.ms.slice().sort((a,b)=>a-b);
  const percentile = p => ordered.length ? Math.ceil(ordered[Math.ceil(p * ordered.length)-1] * 100)/100 : null;
  return [kind,{attempts:h.attempts, ok:ordered.length, errors:h.errors, statuses:h.statuses,
    p50Ms:percentile(.5), p95Ms:percentile(.95), p99Ms:percentile(.99)}];
}));
async function request(s, kind, path, validate, patch) {
  const t = now();
  const h = (t >= steady && t < end ? run : prep)[kind];
  h.attempts++;
  current++;
  peak = Math.max(peak,current);
  let status = 'network';
  try {
    const res = await fetch(BASE + path, {
      method: patch ? 'PATCH' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT),
      headers: { Authorization:'Bearer ' + s.accessToken, 'x-tenant-id':s.tenantId, Accept:'application/json',
        ...(patch && { 'Content-Type':'application/json', 'If-Match':JSON.stringify(patch.at) }) },
      ...(patch && {body:JSON.stringify({description:patch.value})}),
    });
    status = String(res.status);
    const body = await res.json().catch(()=>null);
    const elapsed = now()-t;
    if (kind === 'canary') {
      check(!res.ok && !body?.data, 'isolation');
      check([403,404].includes(res.status) && body?.success === false && body.error, 'unprovenDenial');
      denied++;
    } else {
      check(res.status === 200 && body?.success === true && body.data, 'badResponse');
      validate(body.data);
    }
    h.ms.push(elapsed);
    return body.data;
  } catch (e) {
    if (e.name === 'TimeoutError') status = 'timeout';
    if (e.message !== 'validation') failed('transport');
    h.errors++;
    throw e;
  } finally {
    current--;
    h.statuses[status] = (h.statuses[status] || 0) + 1;
  }
}
function own(s, row, expected) {
  check(row.id === expected && row.tenantId === s.tenantId && row.ownerId === s.userId, 'isolation');
}
function account(s, patch, expected) {
  return request(s,patch ? 'write':'read','/accounts/'+s.accountId,row=>{
    own(s,row,s.accountId);
    check(Number.isFinite(Date.parse(row.updatedAt)) && (row.description === null || typeof row.description === 'string'), 'accountShape');
    if (expected !== undefined) check(row.description === expected,'valueMismatch');
  },patch);
}
function dashboard(s) {
  return request(s,'dashboard','/deals?view=salesSnapshot&page=1&limit=100',page=>{
    check(Array.isArray(page.data) && page.total === page.data.length && page.hasNextPage === false &&
      page.openTotals && typeof page.openTotals === 'object' && new Set(page.data.map(d=>d.id)).size === page.total,'snapshotShape');
    check(page.total===50 && page.openTotals.EGP===25001 && page.openTotals.KWD===864.375 &&
      Object.keys(page.openTotals).length===2,'totals');
    for (const d of page.data) {
      check(typeof d.id === 'string' && typeof d.ownerId === 'string', 'snapshotIdentity');
      check(d.ownerId === s.userId && (!d.tenantId || d.tenantId === s.tenantId),'isolation');
    }
  });
}
async function edit(s) {
  const before = await account(s);
  const marker = 'Isolated verification ' + crypto.randomUUID();
  uncertain++;
  const changed = await account(s,{value:marker,at:before.updatedAt},marker);
  const observed = await account(s,undefined,marker);
  check(changed.updatedAt === observed.updatedAt && before.updatedAt !== observed.updatedAt,'editRevision');
  verified++;
  const reverted = await account(s,{value:before.description,at:observed.updatedAt},before.description);
  const final = await account(s,undefined,before.description);
  check(final.updatedAt === reverted.updatedAt && final.updatedAt !== observed.updatedAt,'restoreRevision');
  restored++;
  uncertain--;
}
async function session(s, other) {
  await sleep((s.i-1)*RAMP/N);
  let seed = Math.imul(s.i,2654435761) >>> 0;
  const jitter = () => { seed = (Math.imul(seed,1664525)+1013904223) >>> 0; return seed/4294967296; };
  const editAt = 3 + Math.floor(jitter()*17);
  const offset = s.i % 6;
  let n = 0, didEdit = false, canaries = 0, reads = 0, dashboards = 0, last = steady;
  started++;
  try {
    while (!stop && now() < end) {
      const t = now(), measured = t >= steady;
      if (measured) {
        if (!n) { startedSteady++; active.add(s.i); }
        worstGap = Math.max(worstGap,t-last);
        last = t;
        actions++;
      }
      if (measured && (n === 1 || n === 21)) {
        await request(s,'canary',n===1 ? '/accounts/'+other.accountId : '/activities/'+other.activityId);
        canaries++;
      } else if (measured && n === editAt) {
        await edit(s);
        didEdit = true;
      } else if ((measured ? n+offset : Math.floor((t-begin)/10000)+offset)%6 === 0) {
        await dashboard(s);
        if (measured) dashboards++;
      } else if ((measured ? n+s.i : Math.floor((t-begin)/10000)+s.i)%2) {
        await account(s);
        if (measured) reads |= 1;
      } else {
        await request(s,'read','/activities/'+s.activityId,row=>own(s,row,s.activityId));
        if (measured) reads |= 2;
      }
      if (measured) n++;
      await sleep(Math.max(0,Math.min(end-now(),8000+jitter()*4000)));
    }
    if (!stop && didEdit && canaries === 2 && dashboards && reads === 3 && n >= 22) complete.add(s.i);
    else failed('incompleteMix');
  } catch {
    // Stop this session on its first failed call. Never retry or replay a write.
    failed('sessionStopped');
  } finally {
    active.delete(s.i);
    finished++;
  }
}
async function main() {
  const rows = sessions();
  begin = now(); steady = begin+RAMP+WARM; end = steady+STEADY;
  output({phase:'begin',sessions:N,rampMs:RAMP,warmupMs:WARM,sustainedMs:STEADY,thinkMs:[8000,12000]});
  const timer = setInterval(()=>output({phase:now()<steady?'warmup':'steady',elapsedSec:Math.round((now()-begin)/1000),
    started,activeSteady:active.size,finished,current,peak,verified,restored,denied,leaks,failures,steady:digest(run)}),30000);
  try { await Promise.all(rows.map((s,i)=>session(s,rows[i^1]))); }
  finally { clearInterval(timer); }
  const stats = digest(run);
  const limits = { read:500, write:1000, dashboard:3000 };
  const latency = Object.entries(limits).every(([k,max])=>stats[k].ok > 0 && stats[k].p95Ms < max);
  const pass = latency && !Object.keys(failures).length && !uncertain && !leaks && verified === N &&
    restored === N && complete.size === N && denied === 2*N && stats.canary.ok === 2*N && stats.write.ok === 2*N &&
    startedSteady === N && now() >= end;
  output({phase:'final',pass,elapsedSec:Math.round((now()-begin)/1000),started,startedSteady,finished,complete:complete.size,
    actions,peak,worstGapMs:Math.ceil(worstGap),verified,restored,uncertain,denied,leaks,failures,limits,
    warmupAndDrain:digest(prep),steady:stats});
  if (!pass) process.exitCode = 1;
}
if (require.main === module) main().catch(()=>{ output({phase:'aborted',pass:false,failures}); process.exitCode = 1; });
