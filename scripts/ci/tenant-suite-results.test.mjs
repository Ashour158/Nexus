import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { caseManifest, checkResults, expectedFiles } from './tenant-suite-results.mjs';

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

test('only the paired CRM invocation owns guided import, including service test roots', () => {
  const guided = 'services/data-service/tests/csv-crm.integration.test.ts';
  const data = 'services/data-service/src/http.test.ts';
  const crm = 'services/crm-service/test/isolation.test.ts';
  const starters = 'services/data-service/tests/crm-starters.integration.test.ts';
  const tracked = [data, crm, guided, starters, 'services/data-service/docs/example.test.ts',
    'services/crm-service/src/test-helper.ts'];
  assert.deepEqual(expectedFiles('data-service', tracked), [data]);
  assert.deepEqual(expectedFiles('crm-service', tracked), [crm]);
  assert.deepEqual(expectedFiles('crm-service', tracked, true), [guided, starters]);
  assert.throws(() => expectedFiles('data-service', tracked, true), /Only CRM/);
});

test('a missing file cannot hide behind another green file or an empty suite', () => {
  const result = report('passed');
  const entry = result.testResults[0];
  entry.name = resolve('one.test.ts');
  assert.throws(() => caseManifest(result, ['one.test.ts', 'two.test.ts']), /Missing suite files/);
  assert.throws(() => caseManifest(result, ['two.test.ts']), /Unexpected/);
  assert.throws(() => caseManifest({ testResults: [entry, entry] }, ['one.test.ts']), /duplicate/);
  entry.assertionResults = [];
  assert.throws(() => caseManifest(result, ['one.test.ts']), /No assertions/);
});

test('manifest records sorted relative names and statuses without diagnostic payloads', () => {
  const result = report('pending', 'passed');
  result.testResults[0].name = resolve('one.test.ts');
  result.testResults[0].assertionResults[0].failureMessages = ['private diagnostic'];
  assert.deepEqual(caseManifest(result, ['one.test.ts']), [
    { file: 'one.test.ts', fullName: 'always runs', status: 'passed' },
    { file: 'one.test.ts', fullName: 'local test', status: 'pending' },
  ]);
});
