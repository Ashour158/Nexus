import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { findRoleViolations, urlUser } from './check-db-url-roles.mjs';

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
