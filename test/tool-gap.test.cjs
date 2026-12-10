'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const test = require('node:test');
const {
  createToolGap,
  sanitizeToolText,
  formatResultContent,
  MAX_ARG_BYTES,
  MAX_RESULT_BYTES,
} = require('../tool-gap.cjs');

const tool = (id, content = [{ type: 'text', text: 'sample' }], isError = false) => ({
  role: 'tool',
  source: { kind: 'tool', callId: id },
  toolCallId: id,
  content,
  ...(isError ? { isError: true } : {}),
});

const open = (batchMs = 10, extra = {}) => {
  const abort = new AbortController();
  const where = new AbortController();
  const batches = [];
  const gap = createToolGap({
    signal: abort.signal,
    advertised: ['glob', 'read', 'write', 'read_image'],
    emitBatch: calls => batches.push(calls),
    batchMs,
    ...extra,
  });
  return { abort, where, batches, gap };
};

test('batches parallel tool calls and delivers all results atomically', async () => {
  const { gap, where, batches } = open(15);
  assert.equal((await gap.invoke('pwsh', {}, where.signal)).isError, true);

  const p1 = gap.invoke('read', { path: 'a.txt' }, where.signal);
  const p2 = gap.invoke('read', { path: 'b.txt' }, where.signal);
  const p3 = gap.invoke('glob', {}, where.signal);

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

  // Image + oversized text result (no attachments service -> placeholder)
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
  const pending = gap.invoke('glob', {}, c1.signal);
  await new Promise(r => setTimeout(r, 20));
  c1.abort();
  assert.equal((await pending).isError, true);
  assert.equal(gap.deliver([tool(batches[0][0].id)]), false);

  const next = gap.invoke('glob', {}, where.signal);
  await new Promise(r => setTimeout(r, 20));
  abort.abort();
  assert.equal((await next).isError, true);
  assert.equal((await gap.invoke('glob', {}, new AbortController().signal)).isError, true);
});

test('delivers native MCP image blocks for read_image while enforcing caps and fallbacks', async () => {
  const pngA = Buffer.from('89504e470d0a1a0a01020304', 'hex');
  const pngB = Buffer.from('ffd8ffe000104a4649460001', 'hex');
  const seenTargets = [];
  const attachments = {
    async readImageRequest(ref, target, signal) {
      assert.ok(signal instanceof AbortSignal);
      seenTargets.push({ id: ref.attachmentId, target });
      if (ref.attachmentId === 'img_err') throw new Error('disk error');
      if (ref.attachmentId === 'img_huge') return { data: Buffer.alloc(4 * 1024 * 1024), mediaType: 'image/png' };
      if (ref.attachmentId === 'img_2') return { data: pngB, mediaType: 'image/jpeg' };
      return { data: pngA, mediaType: 'image/png' };
    },
  };
  const { gap, where, batches } = open(5, {
    attachments,
    imageTargetFn: ref => ({ width: ref.width || 512, height: ref.height || 512, maxBytes: 4 * 1024 * 1024 }),
  });

  const p1 = gap.invoke('read_image', { path: 'shots.png' }, where.signal);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(batches.length, 1);

  // deliver() must return boolean synchronously even while images load asynchronously
  const delivered = gap.deliver([
    tool(batches[0][0].id, [
      { type: 'text', text: 'Loaded screenshots' },
      { type: 'image', attachment: { attachmentId: 'img_1', name: 'a.png', mediaType: 'image/png', width: 640, height: 480 } },
      { type: 'image', offloaded: true, attachment: { attachmentId: 'img_off', name: 'off.png' } },
      { type: 'image', attachment: { attachmentId: 'img_err', name: 'broken.png' } },
      { type: 'image', attachment: { attachmentId: 'img_huge', name: 'huge.png' } },
      { type: 'image', attachment: { attachmentId: 'img_2', name: 'b.jpg', mediaType: 'image/jpeg' } },
      { type: 'image', attachment: { attachmentId: 'img_3', name: 'c.png', mediaType: 'image/png' } },
    ]),
  ]);
  assert.equal(delivered, true);

  const res = await p1;
  assert.equal(res.isError, undefined);
  assert.deepEqual(res.content[0], { type: 'text', text: 'Loaded screenshots' });
  assert.deepEqual(res.content[1], { type: 'image', data: pngA.toString('base64'), mimeType: 'image/png' });
  assert.deepEqual(res.content[2], { type: 'text', text: '[image: off.png]' });
  assert.deepEqual(res.content[3], { type: 'text', text: '[image: broken.png]' });
  // img_huge (4 MiB) + img_1 (12 bytes) exceeds 4 MiB total cap -> falls back to placeholder
  assert.deepEqual(res.content[4], { type: 'text', text: '[image: huge.png]' });
  // img_2 fits within 2-image and 4 MiB caps
  assert.deepEqual(res.content[5], { type: 'image', data: pngB.toString('base64'), mimeType: 'image/jpeg' });
  // img_3 exceeds 2-image cap -> falls back to placeholder
  assert.deepEqual(res.content[6], { type: 'text', text: '[image: c.png]' });
  assert.equal(seenTargets[0].target.width, 640);

  // Also test readImage fallback when readImageRequest is absent
  const fallbackRead = open(5, {
    attachments: {
      async readImage(ref) {
        return { data: pngA, mediaType: ref.mediaType };
      },
    },
  });
  const p2 = fallbackRead.gap.invoke('read_image', { path: 'b.png' }, fallbackRead.where.signal);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(fallbackRead.gap.deliver([
    tool(fallbackRead.batches[0][0].id, [{ type: 'image', attachment: { name: 'b.png', mediaType: 'image/png' } }]),
  ]), true);
  assert.deepEqual((await p2).content, [{ type: 'image', data: pngA.toString('base64'), mimeType: 'image/png' }]);

  // Synchronous formatResultContent export remains synchronous
  const syncOut = formatResultContent([{ type: 'image', attachment: { name: 'sync.png' } }]);
  assert.deepEqual(syncOut, [{ type: 'text', text: '[image: sync.png]' }]);

  // Closing gap while async image read is in-flight settles pending promise immediately
  const slowRead = open(5, {
    attachments: {
      readImageRequest(_ref, _target, sig) {
        return new Promise((_resolve, reject) => {
          sig?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    },
  });
  const pSlow = slowRead.gap.invoke('read_image', { path: 'slow.png' }, slowRead.where.signal);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(slowRead.gap.deliver([
    tool(slowRead.batches[0][0].id, [{ type: 'image', attachment: { name: 'slow.png', mediaType: 'image/png' } }]),
  ]), true);
  slowRead.gap.close();
  assert.equal((await pSlow).isError, true);

  gap.close();
  fallbackRead.gap.close();
});

test('sanitizeToolText handles extended data URIs, base64url, PEM blocks, and avoids false positives', () => {
  // Extended MIME parameters and application/zip / font/*
  const svgUri = `img: data:image/svg+xml;charset=utf-8;base64,${'A'.repeat(300)} end`;
  assert.match(sanitizeToolText(svgUri), /^img: \[binary data URI withheld \(\d+ chars\) — pass a file path or native image instead\] end$/);

  const zipUri = `zip: data:application/zip;base64,${'B'.repeat(300)} end`;
  assert.match(sanitizeToolText(zipUri), /binary data URI withheld/);

  const fontUri = `font: data:font/woff2;charset=binary;base64,${'C'.repeat(300)} end`;
  assert.match(sanitizeToolText(fontUri), /binary data URI withheld/);

  // Real standard base64 (>= 2000 chars)
  const stdB64 = randomBytes(1600).toString('base64');
  assert.match(sanitizeToolText(`start\n${stdB64}\nend`), /^start\n\[large base64 payload withheld \(\d+ chars\)\]\nend$/);

  // Real base64url (-/_) (>= 2000 chars)
  const b64Url = randomBytes(1600).toString('base64url');
  assert.match(sanitizeToolText(`tok=${b64Url}`), /^tok=\[large base64 payload withheld \(\d+ chars\)\]$/);

  // PEM-wrapped multi-line base64 (\n and \r\n)
  const rawPem = randomBytes(1600).toString('base64');
  const pemLf = `-----BEGIN CERTIFICATE-----\n${rawPem.match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----`;
  const cleanPemLf = sanitizeToolText(pemLf);
  assert.match(cleanPemLf, /^-----BEGIN CERTIFICATE-----\n\[large base64 payload withheld \(\d+ chars\)\]\n-----END CERTIFICATE-----$/);

  const pemCrlf = `-----BEGIN CERTIFICATE-----\r\n${rawPem.match(/.{1,64}/g).join('\r\n')}\r\n-----END CERTIFICATE-----`;
  const cleanPemCrlf = sanitizeToolText(pemCrlf);
  assert.match(cleanPemCrlf, /^-----BEGIN CERTIFICATE-----\r\n\[large base64 payload withheld \(\d+ chars\)\]\r\n-----END CERTIFICATE-----$/);

  // False-positive guards: hex dump, single-char repeats, URLs, and paths MUST be preserved untouched
  const hexDump = randomBytes(1500).toString('hex');
  assert.equal(sanitizeToolText(hexDump), hexDump);
  const mixedHex = '0123456789abcdefABCDEF'.repeat(150);
  assert.equal(sanitizeToolText(mixedHex), mixedHex);

  const repeatedA = 'A'.repeat(2500);
  assert.equal(sanitizeToolText(repeatedA), repeatedA);
  const repeatedB = `${'B'.repeat(2500)}==`;
  assert.equal(sanitizeToolText(repeatedB), repeatedB);

  const longUnixPath = `/usr/local/share/${'ComponentDir1/SubFolder2/'.repeat(120)}`;
  assert.equal(sanitizeToolText(longUnixPath), longUnixPath);

  const longUrl = `https://cdn.example.com/v1/${'AssetFolder1/NestedPath2/'.repeat(120)}`;
  assert.equal(sanitizeToolText(longUrl), longUrl);
});

test('auto-flushes staged calls when all active entries are cancelled via requestSignal', async () => {
  const { gap, where, batches } = open(10);
  const c1 = new AbortController();
  const c2 = new AbortController();

  const p1 = gap.invoke('read', { path: 'a.txt' }, c1.signal);
  const p2 = gap.invoke('read', { path: 'b.txt' }, c2.signal);
  await new Promise(r => setTimeout(r, 25));
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 2);

  // Queue staged call while active batch is in-flight
  const pStaged = gap.invoke('write', { path: 'c.txt', content: 'ok' }, where.signal);
  assert.equal(batches.length, 1);

  // Cancelling only c1 leaves c2 active -> staged must NOT flush yet
  c1.abort();
  assert.equal((await p1).isError, true);
  assert.equal(batches.length, 1);
  assert.equal(gap.hasActive(), true);

  // Cancelling c2 empties activeBatch while staged.length > 0 -> staged MUST auto-flush!
  c2.abort();
  assert.equal((await p2).isError, true);
  assert.equal(batches.length, 2);
  assert.equal(batches[1].length, 1);
  assert.equal(batches[1][0].name, 'write');
  assert.equal(gap.hasActive(), true);

  // Deliver result for the auto-flushed staged call cleanly
  assert.equal(gap.deliver([tool(batches[1][0].id, [{ type: 'text', text: 'staged-ok' }])]), true);
  assert.deepEqual(await pStaged, { content: [{ type: 'text', text: 'staged-ok' }] });
  gap.close();
});

test('handles post-dispatch requestSignal abort without staged calls cleanly across deliver()', async () => {
  const { gap, where, batches } = open(10);
  const c1 = new AbortController();

  const p1 = gap.invoke('read', { path: 'a.txt' }, c1.signal);
  await new Promise(r => setTimeout(r, 25));
  assert.equal(batches.length, 1);
  const id1 = batches[0][0].id;

  gap.markDispatched([id1]);
  c1.abort();
  assert.equal((await p1).isError, true);
  assert.equal(gap.hasActive(), true);
  assert.equal(gap.activeIds().has(id1), true);

  // A new invoke arriving before DSH finishes delivering id1 must stage rather than collide
  const pLate = gap.invoke('write', { path: 'late.txt' }, where.signal);
  await new Promise(r => setTimeout(r, 25));
  assert.equal(batches.length, 1);

  // Missing id1 fails deliver without clearing state
  assert.equal(gap.deliver([]), false);
  assert.equal(gap.hasActive(), true);

  // DSH finishes executing id1 and delivers its result -> succeeds so turn survives
  assert.equal(gap.deliver([tool(id1, [{ type: 'text', text: 'completed-in-dsh' }])]), true);
  assert.equal(gap.hasActive(), false);

  // Now staged late call flushes and delivers normally
  assert.equal(gap.flushStaged(), true);
  assert.equal(batches.length, 2);
  const idLate = batches[1][0].id;
  assert.equal(gap.deliver([tool(idLate, [{ type: 'text', text: 'late-ok' }])]), true);
  assert.deepEqual(await pLate, { content: [{ type: 'text', text: 'late-ok' }] });
  gap.close();
});

test('handles post-dispatch requestSignal abort with staged calls and partial batch aborts', async () => {
  // 1. Single dispatched call aborts while staged call is queued: wait for deliver(), then flushStaged()
  const run1 = open(10);
  const c1 = new AbortController();
  const p1 = run1.gap.invoke('read', { path: '1.txt' }, c1.signal);
  await new Promise(r => setTimeout(r, 25));
  assert.equal(run1.batches.length, 1);
  const id1 = run1.batches[0][0].id;

  run1.gap.markDispatched([id1]);
  const pStaged = run1.gap.invoke('write', { path: '2.txt' }, run1.where.signal);
  assert.equal(run1.batches.length, 1);

  c1.abort();
  assert.equal((await p1).isError, true);
  // Must NOT auto-flush staged before DSH delivers id1
  assert.equal(run1.batches.length, 1);
  assert.equal(run1.gap.flushStaged(), false);

  assert.equal(run1.gap.deliver([tool(id1, [{ type: 'text', text: 'done-1' }])]), true);
  assert.equal(run1.gap.flushStaged(), true);
  assert.equal(run1.batches.length, 2);
  const id2 = run1.batches[1][0].id;
  assert.equal(run1.gap.deliver([tool(id2, [{ type: 'text', text: 'done-2' }])]), true);
  assert.deepEqual(await pStaged, { content: [{ type: 'text', text: 'done-2' }] });
  run1.gap.close();

  // 2. Partial post-dispatch abort: batch has [a, b], only a aborts; deliver() requires both a and b
  const run2 = open(10);
  const ca = new AbortController();
  const pa = run2.gap.invoke('read', { path: 'a.txt' }, ca.signal);
  const pb = run2.gap.invoke('read', { path: 'b.txt' }, run2.where.signal);
  await new Promise(r => setTimeout(r, 25));
  assert.equal(run2.batches.length, 1);
  const [callA, callB] = run2.batches[0];

  run2.gap.markDispatched([callA.id, callB.id]);
  ca.abort();
  assert.equal((await pa).isError, true);

  // Delivering only callB fails because callA was dispatched too
  assert.equal(run2.gap.deliver([tool(callB.id, [{ type: 'text', text: 'only-b' }])]), false);
  // Delivering both callA and callB succeeds and resolves callB
  assert.equal(run2.gap.deliver([
    tool(callA.id, [{ type: 'text', text: 'a-late' }]),
    tool(callB.id, [{ type: 'text', text: 'b-ok' }]),
  ]), true);
  assert.deepEqual(await pb, { content: [{ type: 'text', text: 'b-ok' }] });
  run2.gap.close();
});
