'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createToolGap, MAX_ARG_BYTES, MAX_RESULT_BYTES } = require('../tool-gap.cjs');

const tool = (id, content = [{ type: 'text', text: 'fixture' }], isError = false) => ({
  role: 'tool',
  source: { kind: 'tool', callId: id },
  toolCallId: id,
  content,
  ...(isError ? { isError: true } : {}),
});

const open = (batchMs = 10) => {
  const abort = new AbortController();
  const where = new AbortController();
  const batches = [];
  const gap = createToolGap({
    signal: abort.signal,
    advertised: ['read_acp_fixture', 'read', 'write'],
    emitBatch: calls => batches.push(calls),
    batchMs,
  });
  return { abort, where, batches, gap };
};

test('batches parallel tool calls and delivers all results atomically', async () => {
  const { gap, where, batches } = open(15);
  assert.equal((await gap.invoke('pwsh', {}, where.signal)).isError, true);

  const p1 = gap.invoke('read', { path: 'a.txt' }, where.signal);
  const p2 = gap.invoke('read', { path: 'b.txt' }, where.signal);
  const p3 = gap.invoke('read_acp_fixture', {}, where.signal);

  await new Promise(r => setTimeout(r, 35));
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 3);
  const [c1, c2, c3] = batches[0];

  // Missing one id fails deliver without consuming batch
  assert.equal(gap.deliver([tool(c1.id), tool(c2.id)]), false);
  // Duplicate id fails deliver
  assert.equal(gap.deliver([tool(c1.id), tool(c1.id), tool(c2.id), tool(c3.id)]), false);

  assert.equal(gap.deliver([
    { role: 'assistant', content: [{ type: 'tool-call', id: c1.id }] },
    tool(c1.id, [{ type: 'text', text: 'alpha' }]),
    tool(c2.id, [{ type: 'text', text: 'beta' }]),
    tool(c3.id, [{ type: 'text', text: 'gamma' }]),
    { role: 'user', source: { kind: 'runtime-context' }, content: [] },
  ]), true);

  assert.deepEqual(await p1, { content: [{ type: 'text', text: 'alpha' }] });
  assert.deepEqual(await p2, { content: [{ type: 'text', text: 'beta' }] });
  assert.deepEqual(await p3, { content: [{ type: 'text', text: 'gamma' }] });
  gap.close();
});

test('stages overflow calls arriving while a batch is active and flushes them next', async () => {
  const { gap, where, batches } = open(10);
  const p1 = gap.invoke('read', { path: '1.txt' }, where.signal);
  await new Promise(r => setTimeout(r, 25));
  assert.equal(batches.length, 1);

  const p2 = gap.invoke('read', { path: '2.txt' }, where.signal);
  assert.equal(batches.length, 1);

  assert.equal(gap.deliver([tool(batches[0][0].id, [{ type: 'text', text: 'one' }])]), true);
  assert.deepEqual(await p1, { content: [{ type: 'text', text: 'one' }] });

  assert.equal(gap.flushStaged(), true);
  assert.equal(batches.length, 2);
  assert.equal(gap.deliver([tool(batches[1][0].id, [{ type: 'text', text: 'two' }])]), true);
  assert.deepEqual(await p2, { content: [{ type: 'text', text: 'two' }] });
  gap.close();
});

test('supports large args (>32KiB), empty output, image placeholders, and truncates oversized results cleanly', async () => {
  const { gap, where, batches } = open(5);
  const bigArg = 'x'.repeat(64 * 1024);
  const pBig = gap.invoke('write', { content: bigArg }, where.signal);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(batches.length, 1);
  assert.equal(gap.deliver([tool(batches[0][0].id, [])]), true);
  assert.deepEqual(await pBig, { content: [{ type: 'text', text: '(empty output)' }] });

  // Oversized argument > MAX_ARG_BYTES is rejected
  const tooBig = await gap.invoke('write', { content: 'y'.repeat(MAX_ARG_BYTES + 100) }, where.signal);
  assert.equal(tooBig.isError, true);

  // Image + oversized text result
  const pRes = gap.invoke('read', { path: 'img' }, where.signal);
  await new Promise(r => setTimeout(r, 20));
  const hugeText = 'line-of-text\n'.repeat(Math.ceil((MAX_RESULT_BYTES + 5000) / 13));
  assert.equal(gap.deliver([tool(batches[1][0].id, [{ type: 'image', attachment: { name: 'pic.png' } }, { type: 'text', text: hugeText }])]), true);
  const res = await pRes;
  assert.equal(res.isError, undefined);
  assert.equal(res.content[0].text, '[image: pic.png]');
  assert.match(res.content[1].text, /\.\.\.\[truncated \d+ bytes\]$/);
  gap.close();
});

test('request and turn cancellation settle pending callbacks cleanly', async () => {
  const { gap, abort, where, batches } = open(5);
  const c1 = new AbortController();
  const pending = gap.invoke('read_acp_fixture', {}, c1.signal);
  await new Promise(r => setTimeout(r, 20));
  c1.abort();
  assert.equal((await pending).isError, true);
  assert.equal(gap.deliver([tool(batches[0][0].id)]), false);

  const next = gap.invoke('read_acp_fixture', {}, where.signal);
  await new Promise(r => setTimeout(r, 20));
  abort.abort();
  assert.equal((await next).isError, true);
  assert.equal((await gap.invoke('read_acp_fixture', {}, new AbortController().signal)).isError, true);
});
