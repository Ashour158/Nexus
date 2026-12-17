import assert from 'node:assert/strict';
import test from 'node:test';
import { breakingChanges, readSpec } from './check-openapi-diff.mjs';

const schema = { type: 'object', properties: { id: { type: 'string', nullable: true } } };
const base = {
  paths: { '/deals': { get: { responses: { 200: { description: 'ok' } } } } },
  components: { schemas: { Deal: schema } },
};

test('3.1 null unions and additive changes preserve compatibility', () => {
  const next = structuredClone(base);
  next.paths['/deals'].get.parameters = [{ name: 'q', in: 'query' }];
  next.components.schemas.Deal.properties = { id: { type: ['null', 'string'] }, notes: { type: 'string' } };
  assert.deepEqual(breakingChanges(base, next), []);
});
test('blocks removed operations, response codes, field changes and new required inputs', () => {
  for (const change of [
    (s) => delete s.paths['/deals'].get,
    (s) => delete s.paths['/deals'].get.responses[200],
    (s) => { s.paths['/deals'].get.parameters = [{ name: 'q', in: 'query', required: true }]; },
    (s) => { s.components.schemas.Deal.required = ['id']; },
    (s) => { s.components.schemas.Deal.properties.id.type = 'number'; },
    (s) => { delete s.components.schemas.Deal.properties.id; },
  ]) {
    const next = structuredClone(base);
    change(next);
    assert.ok(breakingChanges(base, next).length);
  }
});
test('empty and non-3.1 current documents fail closed', () => {
  assert.throws(() => readSpec('paths: {}', 'empty'));
  assert.throws(() => readSpec(JSON.stringify({ ...base, openapi: '3.0.3', info: { version: '1' } }), 'old'));
});

test('allows enum expansion only for schemas used exclusively as request bodies', () => {
  const spec = structuredClone(base);
  const operation = spec.paths['/deals'].get;
  const schema = { $ref: '#/components/schemas/Deal' };
  operation.requestBody = { content: { 'application/json': { schema } } };
  spec.components.schemas.Deal.properties.id.enum = ['a', 'b'];
  const change = (values) => {
    const next = structuredClone(spec);
    next.components.schemas.Deal.properties.id.enum = values;
    return breakingChanges(spec, next);
  };
  assert.deepEqual(change(['a', 'c', 'b']), []);
  assert.ok(change(['b', 'c']).length);
  assert.ok(change(['a', 'b', 'b']).length);
  operation.responses[200].content = { 'application/json': { schema } };
  assert.ok(change(['a', 'b', 'c']).length);
  delete operation.requestBody;
  assert.ok(change(['a', 'b', 'c']).length);
});
