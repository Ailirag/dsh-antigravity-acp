'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { resolvePermissionOutcome, connect } = require('../acp.cjs');
const { sanitizeToolText, formatResultContent } = require('../tool-gap.cjs');
const { createStatusTracker } = require('../quota.cjs');
const {
  info,
  composePrompt,
  createToolFilter,
  computeImageTarget,
  buildAcpPromptParts,
  isPermittedMcpTitle,
  classifyErrorCode,
} = require('../index.cjs');

test('resolveModel metadata includes context.contextWindow and image modality', () => {
  const m = info('antigravity-acp', 'gemini-4-hydrogen-medium');
  assert.equal(m.contextWindow, 1048576);
  assert.deepEqual(m.context, { contextWindow: 1048576 });
  assert.deepEqual(m.inputModalities, ['text', 'image']);
  const claude = info('antigravity-acp', 'claude-sonnet-5-5-medium');
  assert.deepEqual(claude.context, { contextWindow: 1000000 });
});

test('computeImageTarget preserves small images and scales oversized images', () => {
  assert.deepEqual(computeImageTarget({ width: 800, height: 600 }), {
    width: 800,
    height: 600,
    maxBytes: 4 * 1024 * 1024,
  });
  const scaled = computeImageTarget({ width: 3200, height: 1600 });
  assert.equal(scaled.width, 1600);
  assert.equal(scaled.height, 800);
  assert.equal(scaled.maxBytes, 4 * 1024 * 1024);
  assert.deepEqual(computeImageTarget(undefined), {
    width: 1024,
    height: 1024,
    maxBytes: 4 * 1024 * 1024,
  });
});

test('resolvePermissionOutcome prefers reject_once, never selects reject_always, else cancelled', () => {
  assert.deepEqual(
    resolvePermissionOutcome(
      { options: [{ kind: 'allow_once', optionId: 'a1' }, { kind: 'reject_always', optionId: 'ra' }, { kind: 'reject_once', optionId: 'ro' }] },
      undefined
    ),
    { outcome: 'selected', optionId: 'ro' }
  );
  assert.deepEqual(
    resolvePermissionOutcome(
      { options: [{ kind: 'allow_once', optionId: 'a1' }, { kind: 'reject_always', optionId: 'ra' }] },
      undefined
    ),
    { outcome: 'cancelled' }
  );
  assert.deepEqual(
    resolvePermissionOutcome({ options: [{ kind: 'allow_once', optionId: 'a1' }] }, undefined),
    { outcome: 'cancelled' }
  );
  assert.deepEqual(
    resolvePermissionOutcome({ options: [] }, { outcome: 'selected', optionId: 'allow_once' }),
    { outcome: 'selected', optionId: 'allow_once' }
  );
});

test('acp.cjs replies with reject_once optionId on denied permission over stdio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-perm-test-'));
  const fakeScript = path.join(dir, 'fake-acp.cjs');
  fs.writeFileSync(fakeScript, `
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'session/prompt') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: 99,
            method: 'session/request_permission',
            params: {
              sessionId: msg.params.sessionId,
              toolCall: { title: 'Run bash' },
              options: [
                { kind: 'allow_once', optionId: 'allow_once' },
                { kind: 'reject_once', optionId: 'reject_once' }
              ]
            }
          }) + '\\n');
        } else if (msg.id === 99) {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { stopReason: 'end_turn', sawOutcome: msg.result.outcome }
          }) + '\\n');
        }
      }
    });
  `, 'utf8');

  const wire = connect(process.execPath, dir, {
    onPermission() { return undefined; },
  }, { command: process.execPath, args: [fakeScript] });

  try {
    const res = await wire.prompt({ sessionId: 's1', prompt: [{ type: 'text', text: 'hi' }] });
    assert.deepEqual(res.sawOutcome, { outcome: 'selected', optionId: 'reject_once' });
  } finally {
    await wire.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeToolText strips huge data URIs and raw base64 blobs without touching normal text', () => {
  const normal = 'const x = { ok: true, token: "abc123" };\n// normal log line';
  assert.equal(sanitizeToolText(normal), normal);

  const dataUri = `prefix data:image/png;base64,${'A'.repeat(400)} suffix`;
  const cleanUri = sanitizeToolText(dataUri);
  assert.match(cleanUri, /^prefix \[binary data URI withheld \(\d+ chars\) — pass a file path or native image instead\] suffix$/);

  const realisticB64 = Buffer.from(Array.from({ length: 1800 }, (_, i) => (i * 37 + 13) & 0xff)).toString('base64');
  const rawB64 = `header\n${realisticB64}\nfooter`;
  const cleanRaw = sanitizeToolText(rawB64);
  assert.match(cleanRaw, /^header\n\[large base64 payload withheld \(\d+ chars\)\]\nfooter$/);

  const formatted = formatResultContent([{ type: 'text', text: dataUri }]);
  assert.equal(formatted.length, 1);
  assert.match(formatted[0].text, /binary data URI withheld/);
});

test('buildAcpPromptParts attaches native base64 images and degrades gracefully', async () => {
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const msgs = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Look at this' },
        { type: 'image', attachment: { attachmentId: 'att_1', mediaType: 'image/png', width: 100, height: 100, bytes: 16 } },
        { type: 'image', offloaded: true, attachment: { attachmentId: 'att_offloaded', mediaType: 'image/png', width: 100, height: 100, bytes: 16 } },
        { type: 'image', attachment: { attachmentId: 'att_missing', mediaType: 'image/png', width: 100, height: 100, bytes: 16 } },
      ],
    },
  ];
  const attachments = {
    async readImageRequest(ref) {
      if (ref.attachmentId === 'att_missing') throw Error('not found');
      return { data: pngBytes, mediaType: 'image/png' };
    },
  };
  const parts = await buildAcpPromptParts('prompt body', msgs, { attachments, supportsImage: true });
  assert.equal(parts.length, 2);
  assert.deepEqual(parts[0], { type: 'text', text: 'prompt body' });
  assert.deepEqual(parts[1], {
    type: 'image',
    data: pngBytes.toString('base64'),
    mimeType: 'image/png',
  });
});

test('createStatusTracker records init, tier, usage_update, and turn usage', () => {
  const tracker = createStatusTracker();
  tracker.recordInit({
    agentInfo: { version: '1.5.16' },
    agentCapabilities: { promptCapabilities: { image: true, audio: false, embeddedContext: true } },
  });
  tracker.recordSessionCreated({
    _meta: { antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra-tier' } } },
    models: { availableModels: [{ modelId: 'm1' }, { modelId: 'm2' }] },
  });
  tracker.recordUsageUpdate('sess-1', { sessionUpdate: 'usage_update', used: 25000, size: 100000 });
  tracker.recordTurnUsage('sess-1', 'gemini-4-hydrogen-medium', {
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 200,
    totalTokens: 350,
  });

  const snap = tracker.snapshot('sess-1');
  assert.equal(snap.ok, true);
  assert.equal(snap.cliVersion, '1.5.16');
  assert.deepEqual(snap.tier, { name: 'Google AI Ultra', id: 'g1-ultra-tier' });
  assert.equal(snap.availableModelCount, 2);
  assert.deepEqual(snap.context, { used: 25000, size: 100000, percent: 25 });
  assert.equal(snap.sessionUsage.turns, 1);
  assert.equal(snap.sessionUsage.totalTokens, 350);
  assert.equal(snap.totals.totalTokens, 350);
  assert.equal(snap.quotaBucketsAvailable, false);
});

test('createStatusTracker.probe passes (exe, signal) to verifyExe without treating exe as AbortSignal', async () => {
  let seenExe;
  let seenSignal;
  const ac = new AbortController();
  const tracker = createStatusTracker({
    resolveExe: () => 'C:\\fake\\agy.exe',
    verifyExe: async (exeArg, sigArg) => {
      seenExe = exeArg;
      seenSignal = sigArg;
      throw Error('stop-after-verify');
    },
  });
  const res = await tracker.probe({ refresh: true, signal: ac.signal });
  assert.equal(seenExe, 'C:\\fake\\agy.exe');
  assert.equal(seenSignal, ac.signal);
  assert.equal(res.ok, false);
  assert.match(res.reason, /stop-after-verify/);
});

test('createToolFilter forwards all DSH tools by default and honors permittedTools/blockedTools', () => {
  const defaultFilter = createToolFilter();
  assert.equal(defaultFilter('read'), true);
  assert.equal(defaultFilter('custom_docs_search'), true);
  assert.equal(defaultFilter('mcp__docs-lite__search'), true);
  assert.equal(defaultFilter(''), false);

  const withBlocked = createToolFilter({ blockedTools: ['secret_admin_tool'] });
  assert.equal(withBlocked('custom_docs_search'), true);
  assert.equal(withBlocked('secret_admin_tool'), false);

  const strict = createToolFilter({
    permittedTools: ['read', 'write'],
    extraPermittedTools: ['custom_docs_search'],
    blockedTools: ['write'],
  });
  assert.equal(strict('read'), true);
  assert.equal(strict('custom_docs_search'), true);
  assert.equal(strict('write'), false);
  assert.equal(strict('bash'), false);
});

test('composePrompt delimits current user message when system/runtime context is present', () => {
  assert.equal(composePrompt('', 'hello'), 'hello');
  const updated = composePrompt('[Updated DSH runtime context]\nTASK MEMORY\n[/Updated DSH runtime context]', 'NEW_Q');
  assert.match(updated, /\[Current user message — respond ONLY to this message/);
  assert.match(updated, /\nNEW_Q\n\[\/Current user message\]$/);
});

test('isPermittedMcpTitle blocks prefix spoofing, shell chaining, and foreign MCP servers', () => {
  const allowed = new Set(['read', 'write']);
  assert.equal(isPermittedMcpTitle('Run mcp_dsh_tools_read', allowed), true);
  assert.equal(isPermittedMcpTitle('mcp_dsh_tools_read', allowed), true);
  assert.equal(isPermittedMcpTitle('Run mcp_dsh_tools_read (a.txt)', allowed), true);
  assert.equal(isPermittedMcpTitle('mcp_dsh_tools_read (a.txt)', allowed), true);

  // Prefix spoofing / command chaining must be rejected
  assert.equal(isPermittedMcpTitle('Run mcp_dsh_tools_read && whoami', allowed), false);
  assert.equal(isPermittedMcpTitle('mcp_dsh_tools_read && whoami', allowed), false);
  assert.equal(isPermittedMcpTitle('Run mcp_dsh_tools_read foo', allowed), false);
  assert.equal(isPermittedMcpTitle('Run mcp_dsh_tools_read (a.txt) && whoami', allowed), false);
  assert.equal(isPermittedMcpTitle('Run mcp_dsh_tools_read (a.txt) && (whoami)', allowed), false);
  assert.equal(isPermittedMcpTitle('Run mcp_dsh_tools_read\nwhoami', allowed), false);
  assert.equal(isPermittedMcpTitle({ toolCall: { kind: 'execute', title: 'Run mcp_dsh_tools_read && whoami' } }, allowed), false);
  assert.equal(isPermittedMcpTitle({ toolCall: { kind: 'execute', title: 'Run mcp_dsh_tools_read (whoami)' } }, allowed), false);
  assert.equal(isPermittedMcpTitle({ toolCall: { kind: 'execute', name: 'mcp_dsh_tools_read', title: 'Run mcp_dsh_tools_read' } }, allowed), false);
  assert.equal(isPermittedMcpTitle({ toolCall: { kind: 'edit', title: 'Edit a.txt' } }, allowed), false);
  assert.equal(isPermittedMcpTitle({ toolCall: { kind: 'other', name: 'run_command', title: 'Run mcp_dsh_tools_read' } }, allowed), false);
  assert.equal(isPermittedMcpTitle({ toolCall: { kind: 'other', name: 'mcp_dsh_tools_write', title: 'Run mcp_dsh_tools_read' } }, allowed), false);
  assert.equal(
    isPermittedMcpTitle({ toolCall: { kind: 'other', title: 'Run mcp_dsh_tools_read', _meta: { mcpServer: 'other_server' } } }, allowed),
    false
  );
  // Live agy 1.5.16 permission shape
  assert.equal(
    isPermittedMcpTitle({ toolCall: { kind: 'other', name: 'mcp_dsh_tools_read', title: 'Run mcp_dsh_tools_read' } }, allowed),
    true
  );
  assert.equal(
    isPermittedMcpTitle({ toolCall: { kind: 'other', name: 'mcp_dsh_tools_read', title: 'Run mcp_dsh_tools_read (a.txt)' } }, allowed),
    true
  );
  assert.equal(
    isPermittedMcpTitle({ toolCall: { kind: 'other', title: 'Run mcp_dsh_tools_read (a.txt)' } }, allowed),
    true
  );
  // Tool not in allowed set (e.g. deferred or omitted) must be rejected
  assert.equal(isPermittedMcpTitle('Run mcp_dsh_tools_deferred_tool', allowed), false);
});

test('classifyErrorCode maps context overflow, quota, transport, and auth errors accurately', () => {
  assert.equal(classifyErrorCode(Object.assign(Error('limit'), { code: 'CONTEXT_WINDOW_EXCEEDED' })), 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(classifyErrorCode(Error('Antigravity ACP text exceeds the local 1 MiB limit; compact the session')), 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(classifyErrorCode(Error('This model maximum context length is 1000000 tokens')), 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(classifyErrorCode(Error('Quota exceeded for current billing period')), 'QUOTA');
  assert.equal(classifyErrorCode(Error('HTTP 429 too many requests / rate limit')), 'QUOTA');
  assert.equal(classifyErrorCode(Object.assign(Error('timed out'), { kind: 'timeout' })), 'TRANSPORT');
  assert.equal(classifyErrorCode(Error('Antigravity ACP process ended (code 1)')), 'TRANSPORT');
  assert.equal(classifyErrorCode(Object.assign(Error('auth'), { kind: 'auth', code: -32000 })), 'INVALID_CREDENTIAL');
  assert.equal(classifyErrorCode(Error('Something unexpected')), 'AGY_ACP');
});
