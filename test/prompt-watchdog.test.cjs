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

test('ignores empty or missing toolCallId so watchdog does not stick in workIdleMs', async () => {
  let timedOut = null;
  const wd = new PromptWatchdog(40, 250, (busy, ms) => { timedOut = { busy, ms }; });
  wd.noteUpdate({ update: { sessionUpdate: 'tool_call', status: 'pending' } });
  wd.noteUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: '', status: 'in_progress' } });
  wd.noteUpdate({ update: { sessionUpdate: 'tool_call_update', toolCallId: 42, status: 'in_progress' } });
  assert.equal(wd.tools.size, 0);
  await delay(70);
  assert.deepEqual(timedOut, { busy: false, ms: 40 });
  wd.dispose();
});

test('clears active toolCallId on completed, failed, cancelled, error, and rejected statuses', async () => {
  for (const terminalStatus of ['completed', 'failed', 'cancelled', 'error', 'rejected']) {
    let timedOut = null;
    const wd = new PromptWatchdog(35, 250, (busy, ms) => { timedOut = { busy, ms }; });
    wd.noteUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', status: 'in_progress' } });
    assert.equal(wd.tools.has('tc-1'), true);
    wd.noteUpdate({ update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: terminalStatus } });
    assert.equal(wd.tools.size, 0, `status ${terminalStatus} should remove toolCallId`);
    await delay(65);
    assert.deepEqual(timedOut, { busy: false, ms: 35 }, `status ${terminalStatus} should restore idleMs`);
    wd.dispose();
  }
});

test('does not track a tool_call that arrives already cancelled or rejected', () => {
  const wd = new PromptWatchdog(40, 250, () => {});
  wd.noteUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-c', status: 'cancelled' } });
  wd.noteUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-r', status: 'rejected' } });
  wd.noteUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'tc-e', status: 'error' } });
  assert.equal(wd.tools.size, 0);
  wd.dispose();
});
