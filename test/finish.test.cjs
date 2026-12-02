'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { finishPrompt } = require('../index.cjs');

test('empty end_turn returns EMPTY_RESPONSE and never succeeds', () => {
  for (const projectEnabled of [true, false]) {
    const { reason } = finishPrompt('end_turn', false, projectEnabled);
    assert.equal(reason.kind, 'error');
    assert.equal(reason.failure.code, 'EMPTY_RESPONSE');
    assert.equal(reason.failure.message.includes('not enabled'), !projectEnabled);
  }
});

test('visible response, max_tokens, and cancellation preserve disposition', () => {
  assert.equal(finishPrompt('end_turn', true, true).reason.kind, 'stop');
  assert.equal(finishPrompt('max_tokens', true, true).reason.kind, 'max-tokens');
  assert.equal(finishPrompt('max_turn_requests', false, true).reason.kind, 'max-tokens');
  assert.equal(finishPrompt('cancelled', true, true).reason.kind, 'aborted');
  assert.equal(finishPrompt('refusal', false, true).reason.kind, 'error');
});

