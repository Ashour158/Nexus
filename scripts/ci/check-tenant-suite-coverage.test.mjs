import assert from 'node:assert/strict';
import test from 'node:test';
import { check, matrixServices, parseExclusions, parsePending } from './check-tenant-suite-coverage.mjs';

const WORKFLOW = `jobs:
  suite:
    strategy:
      matrix:
        # a comment
        service:
          - ticket-service
          - audit-consumer
    services:
      postgres:
`;

test('the matrix list is read from the workflow, not from a second copy', () => {
  assert.deepEqual(matrixServices(WORKFLOW), ['ticket-service', 'audit-consumer']);
});

test('a schema service in neither the matrix nor the exclusions fails', () => {
  const { problems } = check({
    matrix: ['ticket-service'],
    schema: ['ticket-service', 'notes-service'],
    exclusions: new Map(),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /notes-service has a prisma schema but is in none of/);
});

test('an exclusion whose service is in the matrix fails: an unused exemption hides the next one', () => {
  const { problems } = check({
    matrix: ['ticket-service'],
    schema: ['ticket-service'],
    exclusions: new Map([['ticket-service', 'used to be excluded']]),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /also excluded/);
});

test('an exclusion whose service no longer exists fails', () => {
  const { problems } = check({
    matrix: ['ticket-service'],
    schema: ['ticket-service'],
    exclusions: new Map([['gone-service', 'was excluded once']]),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /no prisma schema any more/);
});

test('a matrix entry with no schema fails', () => {
  const { problems } = check({
    matrix: ['ticket-service', 'ghost-service'],
    schema: ['ticket-service'],
    exclusions: new Map(),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /ghost-service is in the tenant-suites matrix but has no prisma schema/);
});

test('fully accounted for: no problems', () => {
  const { problems } = check({
    matrix: ['ticket-service'],
    schema: ['ticket-service', 'notes-service'],
    exclusions: new Map([['notes-service', 'pending']]),
  });
  assert.deepEqual(problems, []);
});

test('a pending line that is already in the matrix fails: a to-do that is done makes the count wrong', () => {
  const { problems } = check({
    matrix: ['ticket-service'],
    schema: ['ticket-service'],
    exclusions: new Map(),
    pending: ['ticket-service'],
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /is pending and also in the tenant-suites matrix/);
});

test('a pending service that no longer exists fails', () => {
  const { problems } = check({
    matrix: ['ticket-service'],
    schema: ['ticket-service'],
    exclusions: new Map(),
    pending: ['gone-service'],
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /pending but has no prisma schema any more/);
});

test('a service cannot be both pending and excluded', () => {
  const { problems } = check({
    matrix: [],
    schema: ['notes-service'],
    exclusions: new Map([['notes-service', 'a decision']]),
    pending: ['notes-service'],
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /both pending and excluded/);
});

test('pending counts are reported separately from exclusions', () => {
  const r = check({
    matrix: ['ticket-service'],
    schema: ['ticket-service', 'a-service', 'b-service'],
    exclusions: new Map([['a-service', 'cannot be proved here']]),
    pending: ['b-service'],
  });
  assert.deepEqual(r.problems, []);
  assert.equal(r.covered, 1);
  assert.equal(r.excluded, 1);
  assert.equal(r.pending, 1);
});

test('a reason in the pending file is rejected: it belongs in the exclusions file', () => {
  assert.throws(() => parsePending('notes-service :: because'), /reason belongs in the exclusions file/);
  assert.throws(() => parsePending('a-service\na-service'), /listed twice/);
});

test('an exclusion line without a reason is rejected rather than silently ignored', () => {
  assert.throws(() => parseExclusions('notes-service ::'), /empty service or reason/);
  assert.throws(() => parseExclusions('notes-service'), /without "::"/);
  assert.throws(() => parseExclusions('a-service :: one\na-service :: two'), /listed twice/);
});

test('comments and blank lines are not entries', () => {
  const map = parseExclusions('# a comment\n\nnotes-service :: pending batch two\n');
  assert.deepEqual([...map.keys()], ['notes-service']);
});
