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
  assert.equal(res.schema.properties.mode.const, undefined);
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
  assert.equal(projectToolSchema({ type: 'array', items: { type: 'string' } }).reason, 'not_object');
  assert.equal(projectToolSchema({ type: 'number' }).reason, 'not_object');

  let deep = { type: 'string' };
  for (let i = 0; i < 20; i++) deep = { type: 'object', properties: { nested: deep } };
  assert.equal(projectToolSchema(deep).reason, 'too_deep');
});

test('resolves local #/$defs and #/definitions $ref (Pydantic v2 / FastMCP) including DAG reuse and siblings', () => {
  const pydanticSchema = {
    $defs: {
      Address: {
        type: 'object',
        title: 'Address',
        properties: {
          city: { type: 'string' },
          zip: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null },
        },
        required: ['city'],
      },
      'Status/Code': {
        type: 'string',
        const: 'ok',
      },
    },
    type: 'object',
    properties: {
      billing: { $ref: '#/$defs/Address', description: 'Billing address' },
      shipping: { $ref: '#/$defs/Address', description: 'Shipping address' },
      status: { $ref: '#/$defs/Status~1Code' },
      tags: { type: 'array', items: { type: 'string' }, default: [] },
    },
    required: ['billing'],
  };

  const res = projectToolSchema(pydanticSchema);
  assert.ok('schema' in res, `unexpected failure: ${res.reason}`);
  assert.equal(res.schema.$defs, undefined);
  assert.equal(res.schema.properties.billing.type, 'object');
  assert.equal(res.schema.properties.billing.description, 'Billing address');
  assert.equal(res.schema.properties.billing.properties.city.type, 'string');
  assert.equal(res.schema.properties.shipping.description, 'Shipping address');
  assert.deepEqual(res.schema.properties.status.enum, ['ok']);
  assert.equal(res.schema.properties.status.const, undefined);
  assert.equal(res.schema.properties.tags.default, undefined);

  const draft07 = {
    definitions: {
      Item: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    },
    properties: {
      item: { $ref: '#/definitions/Item' },
    },
  };
  const res07 = projectToolSchema(draft07);
  assert.ok('schema' in res07, `unexpected failure: ${res07.reason}`);
  assert.equal(res07.schema.type, 'object');
  assert.equal(res07.schema.definitions, undefined);
  assert.equal(res07.schema.properties.item.properties.id.type, 'integer');
});

test('detects cyclic $ref cleanly with reason cycle and rejects unsafe $ref pointers', () => {
  const directCycle = {
    type: 'object',
    $defs: {
      Node: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          next: { $ref: '#/$defs/Node' },
        },
      },
    },
    properties: {
      root: { $ref: '#/$defs/Node' },
    },
  };
  assert.equal(projectToolSchema(directCycle).reason, 'cycle');

  const mutualCycle = {
    type: 'object',
    $defs: {
      A: { type: 'object', properties: { b: { $ref: '#/$defs/B' } } },
      B: { type: 'object', properties: { a: { $ref: '#/$defs/A' } } },
    },
    properties: {
      entry: { $ref: '#/$defs/A' },
    },
  };
  assert.equal(projectToolSchema(mutualCycle).reason, 'cycle');

  const rootSelfRef = {
    type: 'object',
    properties: {
      again: { $ref: '#' },
    },
  };
  assert.equal(projectToolSchema(rootSelfRef).reason, 'cycle');

  const unsafeRef = {
    type: 'object',
    $defs: {},
    properties: {
      bad: { $ref: '#/$defs/__proto__' },
    },
  };
  assert.equal(projectToolSchema(unsafeRef).reason, 'unsafe_property_name');
});

test('normalizes OpenAPI nullable: true and strips Zod v4 / Draft-04 / OpenAPI extension keywords', () => {
  const mixedSchema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://example.com/tool.json',
    '~standard': { version: 1, vendor: 'zod', validate: () => ({ value: {} }) },
    'x-vendor-ext': { priority: 1 },
    nullable: true,
    properties: {
      title: { type: 'string', nullable: true, 'x-display': 'Title' },
      role: { type: 'string', enum: ['admin', 'user'], nullable: true },
      score: { type: 'number', minimum: 0, exclusiveMinimum: true, maximum: 100, exclusiveMaximum: false },
      strictScore: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 10 },
      record: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: { type: 'string' } },
      pair: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: false },
      dyn: { type: 'object', patternProperties: { '^foo_': { type: 'string' } }, not: { required: ['forbidden'] } },
      flag: { type: 'boolean', nullable: false },
    },
    dependentRequired: { title: ['flag'] },
  };

  const res = projectToolSchema(mixedSchema);
  assert.ok('schema' in res, `unexpected failure: ${res.reason}`);
  assert.equal(res.schema.type, 'object');
  assert.equal(res.schema.$schema, undefined);
  assert.equal(res.schema.$id, undefined);
  assert.equal(res.schema['~standard'], undefined);
  assert.equal(res.schema['x-vendor-ext'], undefined);
  assert.equal(res.schema.dependentRequired, undefined);
  assert.equal(res.schema.nullable, undefined);

  assert.deepEqual(res.schema.properties.title.type, ['string', 'null']);
  assert.equal(res.schema.properties.title.nullable, undefined);
  assert.equal(res.schema.properties.title['x-display'], undefined);

  assert.deepEqual(res.schema.properties.role.type, ['string', 'null']);
  assert.deepEqual(res.schema.properties.role.enum, ['admin', 'user', null]);

  assert.equal(res.schema.properties.score.minimum, 0);
  assert.equal(res.schema.properties.score.exclusiveMinimum, undefined);
  assert.equal(res.schema.properties.score.exclusiveMaximum, undefined);
  assert.equal(res.schema.properties.strictScore.exclusiveMinimum, 0);
  assert.equal(res.schema.properties.strictScore.exclusiveMaximum, 10);

  assert.equal(res.schema.properties.record.propertyNames, undefined);
  assert.deepEqual(res.schema.properties.record.additionalProperties, { type: 'string' });
  assert.equal(res.schema.properties.pair.prefixItems, undefined);
  assert.equal(res.schema.properties.pair.items, undefined);
  assert.equal(res.schema.properties.dyn.patternProperties, undefined);
  assert.equal(res.schema.properties.dyn.not, undefined);
  assert.equal(res.schema.properties.flag.type, 'boolean');
});

test('flattens root-level oneOf/anyOf object schemas and rejects pure primitive root unions', () => {
  const discriminated = {
    title: 'Lookup',
    oneOf: [
      {
        type: 'object',
        properties: { mode: { const: 'by_id' }, id: { type: 'string' } },
        required: ['mode', 'id'],
      },
      {
        type: 'object',
        properties: { mode: { const: 'by_email' }, email: { type: 'string' } },
        required: ['mode', 'email'],
      },
    ],
  };
  const res = projectToolSchema(discriminated);
  assert.ok('schema' in res, `unexpected failure: ${res.reason}`);
  assert.equal(res.schema.type, 'object');
  assert.equal(res.schema.oneOf, undefined);
  assert.deepEqual(res.schema.properties.mode.enum, ['by_id', 'by_email']);
  assert.equal(res.schema.properties.id.type, 'string');
  assert.equal(res.schema.properties.email.type, 'string');
  assert.deepEqual(res.schema.required, ['mode']);

  const permissiveAnyOf = {
    anyOf: [{ type: 'object' }, { type: 'null' }],
  };
  const resAny = projectToolSchema(permissiveAnyOf);
  assert.ok('schema' in resAny, `unexpected failure: ${resAny.reason}`);
  assert.equal(resAny.schema.type, 'object');
  assert.deepEqual(resAny.schema.properties, {});

  const primitiveUnion = {
    oneOf: [{ type: 'string' }, { type: 'integer' }],
  };
  assert.equal(projectToolSchema(primitiveUnion).reason, 'not_object');
});
