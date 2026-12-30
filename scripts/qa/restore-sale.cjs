'use strict';

// Read a real won deal through the release image on a restored database. Never
// change the running stack's route, worker group, or live database.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

module.exports = async function restoredDeal({ actors, req, base, id }, dealId) {
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.DRILL_RUNNER, 'github-hosted');
  assert.equal(process.env.NEXUS_DRILL_FIXTURES, '1');
  assert.equal(base, 'http://localhost:3100');
  assert.match(String(id), /^\d{1,18}$/);
  assert.match(dealId, /^[a-zA-Z0-9_-]+$/);
  const rep = actors.SALES_REP;
  const route = 'crm/deals/' + dealId;
  const original = await req(rep, route);
  assert.equal(original.status, 'WON');
  const db = 'nexus_drill_sales_' + id;
  const name = 'nexus-drill-sales-' + id;
  const marker = 'Restored sale ' + id;
  const docker = (args, input, env) => execFileSync('docker', args, {
    input, encoding: 'utf8', timeout: 90000, env, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  const pg = (...args) => ['exec', '-i', 'nexus-postgres', ...args];
  const sql = ['psql', '-U', 'nexus', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-d', db];
  const [source] = JSON.parse(docker(['inspect', 'nexus-crm']));
  const networks = Object.keys(source.NetworkSettings.Networks);
  assert.equal(networks.length, 1);
  const env = Object.fromEntries(source.Config.Env.map(entry => {
    const i = entry.indexOf('=');
    return [entry.slice(0,i), entry.slice(i+1)];
  }));
  const url = new URL(env.DATABASE_URL);
  assert.equal(url.pathname, '/nexus_crm');
  assert.equal(url.username, 'nexus_app');
  url.hostname = 'nexus-postgres';
  url.port = '5432';
  url.pathname = '/' + db;
  Object.assign(env, { DATABASE_URL: url.href, CRM_HTTP_ONLY: 'true', PORT: '3001',
    NEXUS_EXTERNAL_PROVIDERS_ENABLED: 'false' });
  delete env.SWEEPER_DATABASE_URL;
  const started = Date.now();
  docker(pg('createdb', '-U', 'nexus', db));
  let container;
  try {
    // No credentials or dumps in the uploaded evidence directory.
    docker(pg('sh', '-ec',
      'pg_dump -U nexus -Fc nexus_crm | pg_restore -U nexus --exit-on-error --no-owner -d "$1"', 'restore', db));
    const changed = docker(pg(...sql, '-v', 'deal=' + dealId, '-v', 'marker=' + marker),
      'UPDATE "Deal" SET name = :\'marker\' WHERE id = :\'deal\' RETURNING 1;');
    assert.equal(changed, '1');
    container = docker(['run', '-d', '--network', networks[0], '--name', name,
      '--memory', '768m', '--cpus', '1', '-p', '127.0.0.1::3001',
      ...Object.keys(env).flatMap(key => ['-e', key]), source.Image], null, { ...process.env, ...env });
    const port = docker(['port', container, '3001/tcp']);
    assert.match(port, /^127\.0\.0\.1:\d+$/);
    const endpoint = 'http://' + port;
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await fetch(endpoint + '/ready', { signal: AbortSignal.timeout(2000) })
        .then(r => r.ok).catch(() => false);
      if (ready) break;
      await sleep(1000);
    }
    assert(ready, 'Restored CRM never ready');
    const r = await fetch(endpoint + '/api/v1/deals/' + dealId, {
      headers: { Authorization: 'Bearer ' + rep.token }, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    assert.equal(r.status, 200);
    const { data } = await r.json();
    assert.equal(data.name, marker);
    for (const field of ['id','ownerId','status','currency','amount']) assert.equal(data[field], original[field]);
    assert.equal((await req(rep, route)).name, original.name);
    console.log('Verified restored CRM seller read and unchanged source in', Date.now() - started, 'ms');
  } finally {
    try { if (container) docker(['rm', '-fv', container]); }
    finally { docker(pg('dropdb', '-U', 'nexus', '--force', db)); }
  }
};
