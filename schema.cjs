'use strict';

const { types } = require('node:util');

const SCHEMA_LIMIT = 64 * 1024;
const MAX_SCHEMA_WORK = 1e5;
const MAX_SCHEMA_DEPTH = 16;

function projectToolSchema(value) {
  try {
    const budget = {
      work: MAX_SCHEMA_WORK,
      chars: SCHEMA_LIMIT,
      ancestors: new WeakSet(),
      refStack: new Set(),
      root: value,
    };
    const projected = sanitizeSchema(value, 0, budget);
    if ('reason' in projected) return projected;
    const normalized = normalizeRootSchema(projected.schema, budget);
    if ('reason' in normalized) return normalized;
    if (Buffer.byteLength(JSON.stringify(normalized.schema), 'utf8') > SCHEMA_LIMIT) {
      return { reason: 'too_large' };
    }
    return normalized;
  } catch (error) {
    return { reason: error instanceof SchemaBudgetExceeded ? 'too_large' : 'unsupported_keyword' };
  }
}

class SchemaBudgetExceeded extends Error {}

function spend(budget, work, chars = 0) {
  budget.work -= work;
  budget.chars -= chars;
  if (budget.work < 0 || budget.chars < 0) throw new SchemaBudgetExceeded();
}

function scalarChars(value) {
  return typeof value === 'string' ? value.length + 2 : String(value).length;
}

function snapshotArray(value, budget) {
  if (types.isProxy(value)) return 'unsupported_keyword';
  if (!Array.isArray(value)) return 'invalid_keyword_value';
  if (Object.getPrototypeOf(value) !== Array.prototype) return 'unsupported_keyword';
  if (Object.getOwnPropertySymbols(value).length > 0) return 'unsupported_keyword';
  const length = Object.getOwnPropertyDescriptor(value, 'length')?.value;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
    return 'unsupported_keyword';
  }
  spend(budget, length);
  const copy = [];
  for (let index = 0; index < length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor) return 'invalid_keyword_value';
    if (!('value' in descriptor)) return 'unsupported_keyword';
    copy.push(descriptor.value);
  }
  return copy;
}

const STRIPPED_KEYS = new Set([
  '$schema',
  '$id',
  '$comment',
  '$defs',
  'definitions',
  '$anchor',
  '$dynamicRef',
  '$dynamicAnchor',
  '$vocabulary',
  'examples',
  'example',
  'deprecated',
  'readOnly',
  'writeOnly',
  'propertyNames',
  'prefixItems',
  'additionalItems',
  'contains',
  'minContains',
  'maxContains',
  'unevaluatedProperties',
  'unevaluatedItems',
  'dependentRequired',
  'dependentSchemas',
  'dependencies',
  'if',
  'then',
  'else',
  'not',
  'patternProperties',
  'contentEncoding',
  'contentMediaType',
  'contentSchema',
  'discriminator',
  'xml',
  'externalDocs',
]);
const METADATA_KEYS = new Set([...STRIPPED_KEYS, 'title', 'description', 'default', 'nullable']);
const STRING_KEYS = new Set(['title', 'description', 'format', 'pattern']);
const NUMBER_KEYS = new Set(['minimum', 'maximum']);
const EXCLUSIVE_NUMBER_KEYS = new Set(['exclusiveMinimum', 'exclusiveMaximum']);
const COUNT_KEYS = new Set(['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties']);
const JSON_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const HIDDEN_KEYS = new Set(['~kind', '~optional', '~readonly', '~immutable', '~unsafe', '~standard']);
const KNOWN_KINDS = new Set([
  'Object',
  'Array',
  'String',
  'Number',
  'Integer',
  'Boolean',
  'Null',
  'Literal',
  'Union',
  'Intersect',
  'Enum',
  'Unknown',
  'Any',
]);
const UNSAFE_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

function plainEntries(value, budget) {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  if (Object.getOwnPropertySymbols(value).length > 0) return undefined;
  const names = Object.getOwnPropertyNames(value);
  spend(budget, names.length);
  const entries = [];
  for (const key of names) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return undefined;
    entries.push([key, descriptor.value]);
  }
  return entries;
}

function resolveLocalRef(root, ref, budget) {
  if (ref === '#') return { target: root };
  if (!ref.startsWith('#/')) return { reason: 'unsupported_keyword' };
  const rawSegments = ref.slice(2).split('/');
  if (rawSegments.length === 0 || rawSegments.length > 16) return { reason: 'unsupported_keyword' };
  let current = root;
  for (const raw of rawSegments) {
    spend(budget, 1);
    const segment = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (UNSAFE_SEGMENTS.has(segment)) return { reason: 'unsafe_property_name' };
    if (!current || typeof current !== 'object' || types.isProxy(current)) {
      return { reason: 'invalid_keyword_value' };
    }
    if (Array.isArray(current)) {
      if (Object.getPrototypeOf(current) !== Array.prototype) return { reason: 'unsupported_keyword' };
      const idx = Number(segment);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= current.length || String(idx) !== segment) {
        return { reason: 'invalid_keyword_value' };
      }
      const desc = Object.getOwnPropertyDescriptor(current, segment);
      if (!desc || !('value' in desc)) return { reason: 'unsupported_keyword' };
      current = desc.value;
    } else {
      const proto = Object.getPrototypeOf(current);
      if (proto !== Object.prototype && proto !== null) return { reason: 'unsupported_keyword' };
      const desc = Object.getOwnPropertyDescriptor(current, segment);
      if (!desc) return { reason: 'invalid_keyword_value' };
      if (!('value' in desc)) return { reason: 'unsupported_keyword' };
      current = desc.value;
    }
  }
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    return { reason: 'invalid_keyword_value' };
  }
  return { target: current };
}

function applyNullable(output, budget) {
  if (typeof output.type === 'string') {
    if (output.type !== 'null') {
      spend(budget, 1, 8);
      output.type = [output.type, 'null'];
    }
  } else if (Array.isArray(output.type)) {
    if (!output.type.includes('null')) {
      spend(budget, 1, 8);
      output.type = [...output.type, 'null'];
    }
  } else if (Array.isArray(output.anyOf)) {
    if (!output.anyOf.some(v => v && v.type === 'null')) {
      spend(budget, 1, 16);
      output.anyOf = [...output.anyOf, { type: 'null' }];
    }
  } else if (Array.isArray(output.oneOf)) {
    if (!output.oneOf.some(v => v && v.type === 'null')) {
      spend(budget, 1, 16);
      output.oneOf = [...output.oneOf, { type: 'null' }];
    }
  }
  if (Array.isArray(output.enum) && !output.enum.includes(null)) {
    spend(budget, 1, 6);
    output.enum = [...output.enum, null];
  }
}

function sanitizeSchema(value, depth, budget, viaRef = false) {
  if (depth > MAX_SCHEMA_DEPTH) return { reason: 'too_deep' };
  if (!value || typeof value !== 'object') return { reason: 'invalid_keyword_value' };
  if (types.isProxy(value)) return { reason: 'unsupported_keyword' };
  if (Array.isArray(value)) return { reason: 'invalid_keyword_value' };
  if (budget.ancestors.has(value)) return { reason: viaRef ? 'cycle' : 'cyclic_schema' };
  spend(budget, 1, 2);
  budget.ancestors.add(value);
  try {
    return sanitizeNode(value, depth, budget);
  } finally {
    budget.ancestors.delete(value);
  }
}

function sanitizeNode(value, depth, budget) {
  const entries = plainEntries(value, budget);
  if (!entries) return { reason: 'unsupported_keyword' };

  let refValue;
  let hasRef = false;
  for (const [key, candidate] of entries) {
    if (key === '__proto__') return { reason: 'unsafe_property_name' };
    if (key === '$ref') {
      hasRef = true;
      refValue = candidate;
    }
  }

  let resolvedBase;
  if (hasRef) {
    if (typeof refValue !== 'string' || !refValue) return { reason: 'invalid_keyword_value' };
    if (budget.refStack.has(refValue)) return { reason: 'cycle' };
    const resolved = resolveLocalRef(budget.root, refValue, budget);
    if ('reason' in resolved) return resolved;
    budget.refStack.add(refValue);
    try {
      const targetResult = sanitizeSchema(resolved.target, depth + 1, budget, true);
      if ('reason' in targetResult) return targetResult;
      resolvedBase = targetResult.schema;
    } finally {
      budget.refStack.delete(refValue);
    }
  }

  const output = resolvedBase ? { ...resolvedBase } : {};
  let hasConst = false;
  let constValue;
  let isNullable = false;

  for (const [key, candidate] of entries) {
    if (key === '$ref') continue;
    if (key.startsWith('~')) {
      if (key === '~standard') continue;
      if (!HIDDEN_KEYS.has(key)) continue;
      if (key === '~kind' && !(typeof candidate === 'string' && KNOWN_KINDS.has(candidate))) {
        continue;
      }
      continue;
    }
    if (key.startsWith('x-')) continue;
    if (candidate === undefined && METADATA_KEYS.has(key)) continue;
    if (STRIPPED_KEYS.has(key)) continue;
    if (key === 'nullable') {
      if (typeof candidate !== 'boolean') return { reason: 'invalid_keyword_value' };
      if (candidate) isNullable = true;
      continue;
    }
    if (key === 'default') {
      if (jsonScalar(candidate)) {
        spend(budget, 0, key.length + 3 + scalarChars(candidate));
        output.default = candidate;
      }
      continue;
    }
    if (key === 'const') {
      if (jsonScalar(candidate)) {
        hasConst = true;
        constValue = candidate;
      }
      continue;
    }
    if (key === 'properties') {
      if (types.isProxy(candidate)) return { reason: 'unsupported_keyword' };
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        return { reason: 'invalid_keyword_value' };
      }
      const propertyEntries = plainEntries(candidate, budget);
      if (!propertyEntries) return { reason: 'invalid_keyword_value' };
      spend(budget, 0, key.length + 5);
      const properties = {};
      for (const [name, schema] of propertyEntries) {
        if (name === '__proto__') return { reason: 'unsafe_property_name' };
        spend(budget, 0, name.length + 3);
        const sanitized = sanitizeSchema(schema, depth + 1, budget);
        if ('reason' in sanitized) return sanitized;
        properties[name] = sanitized.schema;
      }
      output.properties = properties;
      continue;
    }
    if (key === 'items') {
      // Safely strip JSON Schema 2020-12 boolean `items: false/true` (tuple schemas) and Draft-07 tuple arrays.
      if (typeof candidate === 'boolean' || Array.isArray(candidate)) continue;
      spend(budget, 0, key.length + 3);
      const sanitized = sanitizeSchema(candidate, depth + 1, budget);
      if ('reason' in sanitized) return sanitized;
      output.items = sanitized.schema;
      continue;
    }
    if (key === 'additionalProperties' && typeof candidate !== 'boolean') {
      spend(budget, 0, key.length + 3);
      const sanitized = sanitizeSchema(candidate, depth + 1, budget);
      if ('reason' in sanitized) return sanitized;
      output.additionalProperties = sanitized.schema;
      continue;
    }
    if (key === 'anyOf' || key === 'oneOf' || key === 'allOf') {
      const members = snapshotArray(candidate, budget);
      if (typeof members === 'string') return { reason: members };
      if (members.length === 0) return { reason: 'invalid_keyword_value' };
      spend(budget, 0, key.length + 5);
      const variants = [];
      for (const item of members) {
        const sanitized = sanitizeSchema(item, depth + 1, budget);
        if ('reason' in sanitized) return sanitized;
        variants.push(sanitized.schema);
      }
      output[key] = variants;
      continue;
    }
    if (EXCLUSIVE_NUMBER_KEYS.has(key)) {
      // Draft-04 boolean exclusiveMinimum / exclusiveMaximum: safely downgrade by stripping.
      if (typeof candidate === 'boolean') continue;
      if (typeof candidate !== 'number' || !Number.isFinite(candidate)) {
        return { reason: 'invalid_keyword_value' };
      }
      spend(budget, 0, key.length + 3 + scalarChars(candidate));
      output[key] = candidate;
      continue;
    }
    let list;
    if (key === 'enum' || key === 'required' || (key === 'type' && typeof candidate === 'object' && candidate !== null)) {
      const snapshot = snapshotArray(candidate, budget);
      if (typeof snapshot === 'string') return { reason: snapshot };
      list = snapshot;
    }
    let valid;
    if (STRING_KEYS.has(key)) valid = typeof candidate === 'string';
    else if (NUMBER_KEYS.has(key)) valid = typeof candidate === 'number' && Number.isFinite(candidate);
    else if (key === 'multipleOf') valid = typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0;
    else if (COUNT_KEYS.has(key)) valid = Number.isSafeInteger(candidate) && candidate >= 0;
    else if (key === 'uniqueItems' || key === 'additionalProperties') valid = typeof candidate === 'boolean';
    else if (key === 'type') {
      valid =
        (typeof candidate === 'string' && JSON_TYPES.has(candidate)) ||
        (list !== undefined && list.length > 0 && list.every(item => typeof item === 'string' && JSON_TYPES.has(item)));
    } else if (key === 'enum') {
      valid = list !== undefined && list.length > 0 && list.every(jsonScalar);
    } else if (key === 'required') {
      valid = list !== undefined && list.every(item => typeof item === 'string');
    } else {
      // Safely strip unknown benign/vendor schema keywords instead of silently dropping valid MCP tools.
      continue;
    }
    if (!valid) return { reason: 'invalid_keyword_value' };
    const scalars = list ?? [candidate];
    let chars = key.length + 3;
    for (const item of scalars) chars += scalarChars(item);
    spend(budget, 0, chars);
    output[key] = list ?? candidate;
  }

  if (hasConst && !('enum' in output)) {
    spend(budget, 0, 9 + scalarChars(constValue));
    output.enum = [constValue];
  }
  if ('properties' in output && !('type' in output) && !('anyOf' in output) && !('oneOf' in output) && !('allOf' in output)) {
    spend(budget, 0, 16);
    output.type = 'object';
  }
  if (isNullable && depth > 0) {
    applyNullable(output, budget);
  }
  return { schema: output };
}

function mergePropertySchemas(existing, incoming, budget) {
  if (JSON.stringify(existing) === JSON.stringify(incoming)) return existing;
  if (Array.isArray(existing.enum) && Array.isArray(incoming.enum)) {
    const mergedEnum = [...existing.enum];
    for (const val of incoming.enum) {
      if (!mergedEnum.includes(val)) mergedEnum.push(val);
    }
    spend(budget, mergedEnum.length, 16);
    return { ...existing, ...incoming, enum: mergedEnum };
  }
  spend(budget, 1, 16);
  const existingVariants = Array.isArray(existing.anyOf) ? existing.anyOf : [existing];
  return { anyOf: [...existingVariants, incoming] };
}

function isObjectCompatibleVariant(variant) {
  if (!variant || typeof variant !== 'object') return false;
  if (variant.type === 'object') return true;
  if (Array.isArray(variant.type) && variant.type.includes('object')) return true;
  if ('properties' in variant || 'additionalProperties' in variant || 'required' in variant) return true;
  if (!('type' in variant) && ('oneOf' in variant || 'anyOf' in variant || 'allOf' in variant)) return true;
  if (!('type' in variant) && Object.keys(variant).length === 0) return true;
  return false;
}

function collectObjectProperties(branch, mergedProps, budget) {
  if (!branch || typeof branch !== 'object') return;
  if (Array.isArray(branch.allOf)) {
    for (const sub of branch.allOf) {
      collectObjectProperties(sub, mergedProps, budget);
    }
  }
  if (branch.properties && typeof branch.properties === 'object') {
    for (const [k, v] of Object.entries(branch.properties)) {
      if (k === '__proto__') continue;
      mergedProps[k] = Object.prototype.hasOwnProperty.call(mergedProps, k)
        ? mergePropertySchemas(mergedProps[k], v, budget)
        : v;
    }
  }
}

function collectRequiredKeys(branch, outSet) {
  if (!branch || typeof branch !== 'object') return;
  if (Array.isArray(branch.allOf)) {
    for (const sub of branch.allOf) collectRequiredKeys(sub, outSet);
  }
  if (Array.isArray(branch.required)) {
    for (const req of branch.required) outSet.add(req);
  }
}

function flattenRootCombinators(schema, budget) {
  const out = {};
  if (typeof schema.title === 'string') out.title = schema.title;
  if (typeof schema.description === 'string') out.description = schema.description;
  out.type = 'object';

  const mergedProps = schema.properties ? { ...schema.properties } : {};
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
  let hasObjectVariant = schema.type === 'object' || 'properties' in schema;

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      if (!isObjectCompatibleVariant(branch)) continue;
      hasObjectVariant = true;
      collectObjectProperties(branch, mergedProps, budget);
      collectRequiredKeys(branch, requiredSet);
    }
  }

  for (const combinator of ['oneOf', 'anyOf']) {
    if (!Array.isArray(schema[combinator])) continue;
    const branches = schema[combinator];
    const objectBranches = branches.filter(isObjectCompatibleVariant);
    if (objectBranches.length > 0) hasObjectVariant = true;
    let commonRequired = null;
    for (const branch of objectBranches) {
      collectObjectProperties(branch, mergedProps, budget);
      const branchReq = new Set();
      collectRequiredKeys(branch, branchReq);
      if (commonRequired === null) {
        commonRequired = branchReq;
      } else {
        for (const req of [...commonRequired]) {
          if (!branchReq.has(req)) commonRequired.delete(req);
        }
      }
    }
    if (commonRequired) {
      for (const req of commonRequired) requiredSet.add(req);
    }
  }

  if (!hasObjectVariant) {
    return { reason: 'not_object' };
  }

  out.properties = mergedProps;
  if (requiredSet.size > 0) {
    out.required = [...requiredSet];
  }
  return { schema: out };
}

function normalizeRootSchema(schema, budget) {
  if ('type' in schema) {
    if (schema.type === 'object') {
      if ('oneOf' in schema || 'anyOf' in schema || 'allOf' in schema) {
        return flattenRootCombinators(schema, budget);
      }
      return { schema };
    }
    return { reason: 'not_object' };
  }
  if ('oneOf' in schema || 'anyOf' in schema || 'allOf' in schema) {
    return flattenRootCombinators(schema, budget);
  }
  if ('properties' in schema || 'additionalProperties' in schema || 'required' in schema) {
    spend(budget, 1, 16);
    schema.type = 'object';
    return { schema };
  }
  return { reason: 'not_object' };
}

function jsonScalar(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  return value === null || typeof value === 'string' || typeof value === 'boolean';
}

module.exports = { projectToolSchema };
