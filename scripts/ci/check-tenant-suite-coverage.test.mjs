import assert from 'node:assert/strict';
import test from 'node:test';
import { check, matrixServices, parseExclusions } from './check-tenant-suite-coverage.mjs';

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
  assert.match(problems[0], /notes-service has a prisma schema but is neither/);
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

test('an exclusion line without a reason is rejected rather than silently ignored', () => {
  assert.throws(() => parseExclusions('notes-service ::'), /empty service or reason/);
  assert.throws(() => parseExclusions('notes-service'), /without "::"/);
  assert.throws(() => parseExclusions('a-service :: one\na-service :: two'), /listed twice/);
});

test('comments and blank lines are not entries', () => {
  const map = parseExclusions('# a comment\n\nnotes-service :: pending batch two\n');
  assert.deepEqual([...map.keys()], ['notes-service']);
});
