'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { projectToolSchema } = require('../schema.cjs');

test('strips annotations and TypeBox metadata while preserving valid schema', () => {
  const input = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    '~kind': 'Object',
    type: 'object',
    properties: {
      mode: { '~kind': 'Literal', const: 'fast', description: 'Mode' },
      count: { type: 'integer', minimum: 1, default: 2, examples: [2] },
    },
    required: ['mode'],
    additionalProperties: false,
  };
  const res = projectToolSchema(input);
  assert.ok('schema' in res);
  assert.equal(res.schema.$schema, undefined);
  assert.equal(res.schema['~kind'], undefined);
  assert.deepEqual(res.schema.properties.mode.enum, ['fast']);
  assert.equal(res.schema.properties.count.default, 2);
  assert.equal(res.schema.properties.count.examples, undefined);
});

test('rejects cyclic schemas, __proto__, non-object roots, and excessive depth', () => {
  const cyclic = { type: 'object', properties: {} };
  cyclic.properties.self = cyclic;
  assert.equal(projectToolSchema(cyclic).reason, 'cyclic_schema');

  const proto = { type: 'object', properties: Object.defineProperty({}, '__proto__', { value: { type: 'string' }, enumerable: true }) };
  assert.equal(projectToolSchema(proto).reason, 'unsafe_property_name');

  assert.equal(projectToolSchema({ type: 'string' }).reason, 'not_object');

  let deep = { type: 'string' };
  for (let i = 0; i < 20; i++) deep = { type: 'object', properties: { nested: deep } };
  assert.equal(projectToolSchema(deep).reason, 'too_deep');
});

