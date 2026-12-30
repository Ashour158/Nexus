// Run inside a CRM-only network namespace shared with two disposable Desk instances.
import { createServer } from 'node:https';
import { request } from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, writeFileSync, renameSync } from 'node:fs';
import assert from 'node:assert/strict';

assert.equal(process.env.NEXUS_PAIR_FIXTURE, 'network-disabled');
const {
  bundles,
  password,
  key,
  cert,
  pending: { source, accountId },
} = JSON.parse(await new Response(process.stdin).text());
const { buildServer } = await import('./dist/server.js');
const { verifyDeskCase } = await import('../finance-service/dist/services/service-estimates.js');
const { app, prismaHealth } = await buildServer();
await app.listen({ host: '127.0.0.1', port: 3901 });
process.env.CRM_SERVICE_URL = 'http://127.0.0.1:3901';
for (const [front, back] of [
  [3981, 3010],
  [3982, 3110],
]) {
  const proxy = createServer({ key, cert }, (incoming, out) => {
    const upstream = request(
      {
        hostname: '127.0.0.1',
        port: back,
        path: incoming.url,
        method: incoming.method,
        headers: incoming.headers,
      },
      (res) => {
        out.writeHead(res.statusCode, res.headers);
        res.pipe(out);
      },
    );
    upstream.on('error', () => {
      out.writeHead(502);
      out.end();
    });
    incoming.pipe(upstream);
  });
  await new Promise((resolve) => proxy.listen(front, '127.0.0.1', resolve));
}
const login = await fetch('http://127.0.0.1:3000/api/v1/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'super_admin@example.test', workspaceSlug: 'crm26', password }),
});
assert.equal(login.status, 200);
const auth = 'Bearer ' + (await login.json()).data.accessToken;
const { contactId } = source;
const url = '/api/v1/accounts/' + accountId + '/desk';
const [original, replacement] = bundles;
const rosterPath = '/tmp/qa-roster.json';
process.env.NEXUS_DESK_ROSTER_PATH = rosterPath;
function apply(bundle, roster = bundle.roster) {
  writeFileSync(rosterPath + '.new', JSON.stringify(roster), { mode: 0o600 });
  renameSync(rosterPath + '.new', rosterPath);
  process.env.NEXUS_DESK_BRIDGE = JSON.stringify(bundle.crm);
}
async function summary(expected) {
  const response = await fetch('http://127.0.0.1:3901' + url + '?contactId=' + contactId, {
    headers: { authorization: auth },
  });
  const body = await response.json();
  assert.equal(response.status, expected, 'summary ' + response.status + ' ' + (body.error?.code ?? ''));
  return body.data ?? body;
}
async function command(bundle, expected, operation = 'account', payload = { contactId }) {
  const [p] = bundle.crm;
  const body = {
    pairId: p.pairId,
    epoch: p.epoch,
    accountId,
    actorId: p.links[0].deskActors[0],
    requestId: randomUUID(),
    issuedAt: new Date().toISOString(),
    operation,
    payload,
  };
  const signature = createHmac('sha256', p.secret).update(JSON.stringify(body)).digest('hex');
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/desk-bridge/command',
    headers: { 'x-tenant-id': 'crm26', 'x-nexus-signature': signature },
    payload: body,
  });
  assert.equal(response.statusCode, expected, operation + ' ' + response.statusCode);
  return response.json();
}
apply(original);
const before = await summary(200);
assert.ok(before.total > 0 && before.cases.length);
await command(original, 200);
await command(replacement, 403);
for (const index of [0, 1]) {
  for (const patch of [{ entitled: false }, { activeActors: [] }, { terms: 'changed' }]) {
    const roster = structuredClone(original.roster);
    Object.assign(roster.tenants[index], patch);
    apply(original, roster);
    // Seat removal is specific to the actor on that side. Terms and plan
    // changes invalidate both directions of the grant.
    const seatChange = 'activeActors' in patch;
    await summary(seatChange && index === 1 ? 200 : 403);
    await command(original, seatChange && index === 0 ? 200 : 403);
  }
}
apply(original);
assert.equal((await summary(200)).total, before.total);
console.log(
  'PASS two approved sides, six independent entitlement, seat and terms changes; pending peer denied',
);
const referral = { contactId, caseId: source.caseId, intentId: randomUUID(), reason: 'Synthetic handoff' };
await command(original, 200, 'referral', referral);
const revoked = await app.inject({
  method: 'POST',
  url: url + '/disconnect',
  headers: { authorization: auth },
  payload: { confirmAccountId: accountId },
});
assert.equal(revoked.statusCode, 200);
await command(original, 403);
await summary(403);
await assert.rejects(verifyDeskCase(accountId, source, auth, source), (e) => e.statusCode === 404);
apply(replacement);
await summary(403);
writeFileSync('/tmp/needs-plan', '1');
for (let i = 0; i < 100 && !existsSync('/tmp/plan-ready'); i++)
  await new Promise((resolve) => setTimeout(resolve, 200));
assert.ok(existsSync('/tmp/plan-ready'));
const after = await summary(200);
console.log('PASS live Desk Billing denied absent subscription, allowed newly active subscription');
assert.ok(after.total > 0 && after.cases.length);
assert.ok(
  after.cases.every(
    (row) => !before.cases.some((previous) => previous.id === row.id) && row.id !== source.caseId,
  ),
);
await command(replacement, 200);
await command(original, 403, 'referral', referral);
const referrals = await command(replacement, 200, 'referrals', { contactId, caseId: source.caseId });
assert.deepEqual((referrals.data ?? referrals).referrals, []);
await assert.rejects(verifyDeskCase(accountId, source, auth, source), (e) => e.statusCode === 404);
apply(original);
await command(original, 403);
await summary(403);
console.log(
  'PASS switched live tenant summaries',
  before.total,
  after.total,
  'without stale referral or rollback access',
);
await app.close();
await prismaHealth.$disconnect();
process.exit(0);
