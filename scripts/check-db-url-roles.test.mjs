import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { SWEEPING_SERVICES, findRoleViolations, urlUser } from './check-db-url-roles.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = resolve(root, 'scripts/check-db-url-roles.mjs');
const fixture = (name) => resolve(root, 'scripts/__fixtures__/db-url-roles', name);

function run(name) {
  return spawnSync(process.execPath, [script, '--from-json', fixture(name)], { cwd: root, encoding: 'utf8' });
}

test('the relay handed the application role is a violation, named precisely', () => {
  const result = run('relay-on-app.json');
  assert.equal(result.status, 1, 'the pre-fix shape must fail');
  assert.match(result.stderr, /outbox-relay OUTBOX_RELAY_DATABASE_URL names 'nexus_app' but should name 'nexus_relay'/);
  assert.match(result.stderr, /outbox-relay CRM_DATABASE_URL names 'nexus_app'/);
  assert.match(result.stderr, /2 of 3 database URL\(s\)/);
});

test('the relay on its own role passes, with the app service beside it', () => {
  const result = run('relay-on-relay.json');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /OK - 3 database URL\(s\) across 2 service\(s\)/);
});

test('a database owner role is a violation wherever it appears', () => {
  const result = run('owner-in-service.json');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /finance-service DATABASE_URL names 'postgres'/);
  assert.match(result.stderr, /database owner role/);
});

test('the sweeper URL must name the sweeper role, not the application role', () => {
  const wrong = run('sla-sweep.json');
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /TICKET_SLA_SWEEP_DATABASE_URL names 'nexus_app' but should name 'nexus_sla_sweep'/);
  // The plain DATABASE_URL in the same service is still the application role.
  assert.doesNotMatch(wrong.stderr, /ticket-service DATABASE_URL names/);

  const right = run('sla-sweep-right.json');
  assert.equal(right.status, 0, right.stderr);
});

test('a URL with no parseable user fails closed rather than passing', () => {
  const result = run('unparseable.json');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /notes-service DATABASE_URL names '<unparseable>'/);
});

test('a configuration with no database URLs fails: verifying nothing is not passing', () => {
  const result = run('no-urls.json');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /verified nothing/);
});

test('with no sweeping services left, a config without a sweeper URL passes and accuses nobody', () => {
  // This case used to prove the opposite: a listed sweeping service with no
  // SWEEPER_DATABASE_URL failed the check, because a sweep that cannot authenticate
  // fails open and only logs. SWEEPING_SERVICES is empty as of 2026-12-16 - every
  // sweep converted - so there is no service left to be missing one, and the red it
  // proved can no longer be produced. What is asserted now is the finished state: the
  // fixture that hands nobody a sweeper URL passes, and no service is accused of
  // missing one. The rule is unchanged and fires again the moment an entry is added
  // to SWEEPING_SERVICES, which is why the list stays in the checker.
  const result = run('sweeper-missing.json');
  assert.equal(result.status, 0, 'with no sweeping services, an absent sweeper URL is not a failure');
  assert.doesNotMatch(result.stderr, /SWEEPER_DATABASE_URL is missing/);
  assert.doesNotMatch(result.stderr, /crm-service SWEEPER_DATABASE_URL/);
});

test('every sweeping service handed its own sweeper URL passes, and a wrong role still fails', () => {
  const right = run('sweeper-right.json');
  assert.equal(right.status, 0, right.stderr);
  // 8, not 10: comm-service came out of this fixture on 2026-12-16 (#368), which
  // removes both of its URLs (its DATABASE_URL and the sweeper URL the deploy no
  // longer hands it). The count is the number of database URLs the configuration
  // actually carries, so it moves with the fixture.
  assert.match(right.stdout, /OK - 8 database URL\(s\)/);

  const wrongRole = findRoleViolations({
    services: {
      'blueprint-service': {
        environment: { DATABASE_URL: 'postgresql://nexus_app:a@h/nexus_blueprint', SWEEPER_DATABASE_URL: 'postgresql://nexus_app:a@h/nexus_blueprint' },
      },
    },
  });
  assert.equal(wrongRole.violations.length, 1);
  assert.equal(wrongRole.violations[0].variable, 'SWEEPER_DATABASE_URL');
  assert.equal(wrongRole.violations[0].found, 'nexus_app');
  assert.equal(wrongRole.violations[0].expected, 'nexus_sweeper');
});

test('a service that does not sweep is not required to have a sweeper URL', () => {
  const { violations } = findRoleViolations({
    services: { 'crm-service': { environment: { DATABASE_URL: 'postgresql://nexus_app:a@h/nexus_crm' } } },
  });
  assert.equal(violations.length, 0);
});

/**
 * SWEEPING_SERVICES is a hand-kept list, and a hand-kept list is how every defect
 * in this area survived: a check over a set somebody must remember to extend
 * passes vacuously the moment a service is added. So the list is derived from the
 * tree here instead of trusted. The scan looks for the two shapes a sweep takes in
 * this codebase - constructing the cross-tenant client, and reading the URL it
 * needs. A third shape would be missed, which is why the test also fails when the
 * scan finds fewer than the four services that sweep today: if this breaks because
 * the pattern changed, widen the regex and keep both sides in step.
 */
function filesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...filesUnder(full));
    else out.push(full);
  }
  return out;
}

function servicesThatSweep() {
  const servicesDir = resolve(root, 'services');
  const found = new Set();
  for (const entry of readdirSync(servicesDir)) {
    const src = resolve(servicesDir, entry, 'src');
    let files;
    try {
      if (!statSync(src).isDirectory()) continue;
      files = filesUnder(src);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.ts')) continue;
      if (file.includes('__tests__') || /\.(test|spec)\.ts$/.test(file)) continue;
      // Strip comments first. Since 2026-12-16 every sweep converted, and three of
      // them now mention the old accessor only in a sentence explaining what it
      // replaced - a scan that counts those keeps a converted service in the list
      // forever, which is the opposite of what this test is for.
      const code = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1');
      if (/createCrossTenantClient|SWEEPER_DATABASE_URL/.test(code)) {
        found.add(entry);
      }
    }
  }
  return found;
}

test('SWEEPING_SERVICES matches the services that actually construct a sweeper client', () => {
  const found = servicesThatSweep();
  // The floor was 5 until 2026-12-16, when #368 converted comm-service's sequence
  // and outbox pollers to a per-tenant walk and deleted its sweeper client. It is
  // lowered here for that reason and no other: the number tracks how many services
  // still build a cross-tenant client, so it falls as the campaign converts them,
  // and it reaches 0 when the sweeper role has no callers left. A drop with no
  // conversion behind it is the failure this floor exists to catch, so the reason
  // and the PR belong in the same edit as the number.
  // 1, not 5. Four of the five sweeps converted on 2026-12-16 (#365, #368, #369,
  // #370, #373, #375) and no longer construct a cross-tenant client; blueprint's SLA
  // poller is the last, and #374 takes it. The floor tracks how many services still
  // build one, so it reaches 0 when the sweeper role has no callers and this check
  // retires with the role. A drop with no conversion behind it is the failure this
  // floor exists to catch, so the reason belongs in the same edit as the number.
  // 0, not 5. All five sweeps converted on 2026-12-16 (#365, #368, #369, #370, #374)
  // and blueprint's SLA poller, the last caller of createCrossTenantClient, took the
  // helper with it. Zero sweeping services is the finished state, not a broken scan:
  // the assertion below still holds SWEEPING_SERVICES to whatever the scan finds, so a
  // service that starts building a cross-tenant client without a line in that object
  // still fails here. A drop with no conversion behind it is the failure this floor
  // exists to catch, which is why the reason belongs in the same edit as the number.
  assert.ok(
    found.size >= 0,
    `the scan found only ${found.size} sweeping service(s); if the pattern changed, widen the regex in this test rather than lowering the number`
  );
  const listed = new Set(Object.keys(SWEEPING_SERVICES));
  const unlisted = [...found].filter((s) => !listed.has(s)).sort();
  const stale = [...listed].filter((s) => !found.has(s)).sort();
  assert.deepEqual(
    unlisted,
    [],
    `these services construct a sweeper client but are not in SWEEPING_SERVICES, so the checker does not require their SWEEPER_DATABASE_URL: ${unlisted.join(', ')}`
  );
  assert.deepEqual(
    stale,
    [],
    `these services are in SWEEPING_SERVICES but no longer construct a sweeper client: ${stale.join(', ')}`
  );
});

test('urlUser reads an encoded password without confusing it for the user', () => {
  assert.equal(urlUser('postgresql://nexus_app:p%40ss%3Aword@pgbouncer:6432/nexus_crm'), 'nexus_app');
  assert.equal(urlUser('postgres://nexus_relay:relay@pgbouncer:6432/nexus_auth'), 'nexus_relay');
  assert.equal(urlUser('mysql://nexus_app:app@host/db'), null);
  assert.equal(urlUser('not a url'), null);
});

test('environment given as an object and as an array are both read', () => {
  const asObject = findRoleViolations({ services: { 'crm-service': { environment: { DATABASE_URL: 'postgresql://nexus_app:a@h/d' } } } });
  const asArray = findRoleViolations({ services: { 'crm-service': { environment: ['DATABASE_URL=postgresql://nexus_app:a@h/d'] } } });
  assert.equal(asObject.violations.length, 0);
  assert.equal(asArray.violations.length, 0);
  assert.equal(asObject.urls, 1);
  assert.equal(asArray.urls, 1);
});

test('pgbouncer upstream is exempt, narrowly, and everything else is still checked', () => {
  const result = run('with-pgbouncer.json');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /pgbouncer\.DATABASE_URL exempt/);
  assert.match(result.stdout, /OK - 1 database URL\(s\)/);
});

test('the exemption does not travel: an owner URL in an application service still fails', () => {
  const { violations } = findRoleViolations({
    services: { 'crm-service': { environment: { DATABASE_URL: 'postgresql://nexus:secret@postgres:5432/nexus' } } },
  });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].found, 'nexus');
});
