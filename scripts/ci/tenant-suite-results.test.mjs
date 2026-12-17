import assert from 'node:assert/strict';
import test from 'node:test';
import { checkResults } from './tenant-suite-results.mjs';

const matrix = ['auth-service', 'crm-service'];
const allowed = '# Conditional checks\r\nauth-service :: local test\r\n';
function report(...statuses) {
  return { testResults: [{ assertionResults: statuses.map((status, index) => ({
    status, fullName: index === 0 ? 'local test' : 'always runs',
  })) }] };
}

test('a different matrix row cannot grant a skip or trigger a stale exemption', () => {
  assert.equal(checkResults('crm-service', report('passed'), allowed, matrix), 1);
  assert.equal(checkResults('auth-service', report('pending', 'passed'), allowed, matrix), 1);
  assert.throws(() => checkResults('auth-service', report('passed'), allowed, matrix), /stale/);
  for (const status of ['pending', 'skipped', 'todo']) {
    assert.throws(() => checkResults('crm-service', report(status, 'passed'), allowed, matrix), /unexpected/);
  }
});

test('unknown or malformed service entries cannot be orphaned', () => {
  for (const line of ['removed-service :: local test', 'missing delimiter']) {
    assert.throws(() => checkResults('crm-service', report('passed'), line, matrix), /Invalid skip/);
  }
});

test('empty, entirely skipped or failed runs cannot pass', () => {
  assert.throws(() => checkResults('auth-service', report(), '', matrix), /no suite/);
  assert.throws(() => checkResults('auth-service', report('skipped'), allowed, matrix), /no suite/);
  assert.throws(() => checkResults('auth-service', report('failed', 'passed'), allowed, matrix), /failed/);
});
