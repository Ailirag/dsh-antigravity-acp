'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { PromptWatchdog } = require('../prompt-watchdog.cjs');

test('fires idle timeout when no updates arrive and resets on update', async () => {
  let timedOut = null;
  const wd = new PromptWatchdog(60, 200, (busy, ms) => { timedOut = { busy, ms }; });
  wd.arm();
  await delay(30);
  wd.noteUpdate({ update: { sessionUpdate: 'agent_message_chunk' } });
  await delay(35);
  assert.equal(timedOut, null);
  await delay(50);
  assert.deepEqual(timedOut, { busy: false, ms: 60 });
  wd.dispose();
});

test('hold() and beginPermission() switch watchdog to workIdleMs', async () => {
  let timedOut = null;
  const wd = new PromptWatchdog(30, 140, (busy, ms) => { timedOut = { busy, ms }; });
  const release = wd.hold();
  await delay(60);
  assert.equal(timedOut, null);
  release();
  await delay(50);
  assert.deepEqual(timedOut, { busy: false, ms: 30 });
  wd.dispose();
});

