'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const plugin = require('../index.cjs');
const { createStatusTracker } = require('../quota.cjs');
const { openMcp } = require('../mcp.cjs');

const REQUIRED_ADAPTER_METHODS = [
  'providerInfo',
  'providerRetryPolicy',
  'imageRequestPricing',
  'imageRequestTarget',
  'listModels',
  'resolveModel',
  'prepareCall',
  'stream',
];

function createStubCtx() {
  let registeredAdapter;
  const registeredTools = new Map();
  const disposers = [];
  const ctx = {
    on() {},
    get() { return undefined; },
    effect(fn) {
      const res = typeof fn === 'function' ? fn() : undefined;
      if (typeof res === 'function') disposers.push(res);
    },
    tools: {
      register(tool) {
        registeredTools.set(tool.name, tool);
        return () => registeredTools.delete(tool.name);
      },
    },
    llm: {
      registerAdapter(_providers, adapter) {
        registeredAdapter = adapter;
        return () => {};
      },
    },
    agents: { currentInitiator() { return undefined; }, get() { return undefined; } },
    sessions: { get() { return undefined; } },
  };
  return {
    ctx,
    getAdapter: () => registeredAdapter,
    getTool: name => registeredTools.get(name),
    dispose: () => { for (const d of disposers) d(); },
  };
}

test('registered adapter implements full LlmAdapter contract without throwing', async () => {
  const stub = createStubCtx();
  const exe = process.execPath;
  plugin.apply(stub.ctx, { exe, bindingStore: null });
  try {
    const adapter = stub.getAdapter();
    assert.ok(adapter, 'adapter must be registered');
    for (const method of REQUIRED_ADAPTER_METHODS) {
      assert.equal(typeof adapter[method], 'function', `adapter.${method} must be a function`);
    }
    assert.equal(adapter.imageRequestPricing('antigravity-acp', 'gemini-4-hydrogen-medium'), undefined);
    const target = adapter.imageRequestTarget('antigravity-acp', 'gemini-4-hydrogen-medium', {
      width: 2000,
      height: 1000,
    });
    assert.deepEqual(target, { width: 1600, height: 800, maxBytes: 4 * 1024 * 1024 });

    const resolved = await adapter.resolveModel('antigravity-acp', 'gemini-4-hydrogen-medium');
    assert.equal(resolved.context?.contextWindow, 1048576);
    assert.ok(resolved.inputModalities?.includes('image'));
  } finally {
    stub.dispose();
  }
});

test('createTurnVisibility ignores reasoning-only chunks and resets across tool-call steps', () => {
  // 1. Thought-only turn -> EMPTY_RESPONSE
  const v1 = plugin.createTurnVisibility();
  v1.noteUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'thinking...' } });
  v1.noteUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: '   \n\t ' } });
  assert.equal(v1.hasVisible, false);
  const f1 = v1.finish('end_turn', true);
  assert.equal(f1.reason.kind, 'error');
  assert.equal(f1.reason.failure.code, 'EMPTY_RESPONSE');

  // 2. Step 1 has text/thought + tool call, Step 2 ends with 0 visible text -> EMPTY_RESPONSE
  const v2 = plugin.createTurnVisibility();
  v2.noteUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'plan step 1' } });
  v2.noteUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Checking files...' } });
  assert.equal(v2.hasVisible, true);
  v2.resetForNextStep();
  assert.equal(v2.hasVisible, false);
  const f2 = v2.finish('end_turn', true);
  assert.equal(f2.reason.kind, 'error');
  assert.equal(f2.reason.failure.code, 'EMPTY_RESPONSE');

  // 3. Step 2 emits visible answer -> stop
  v2.noteUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Done.' } });
  assert.equal(v2.finish('end_turn', true).reason.kind, 'stop');
});

test('cold-cache status probe passes real AbortSignal to fs.createReadStream without TypeError', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-cold-probe-'));
  const dummyFile = path.join(dir, 'dummy.bin');
  fs.writeFileSync(dummyFile, 'hello-acp', 'utf8');
  const ac = new AbortController();
  try {
    let streamReadOk = false;
    const tracker = createStatusTracker({
      resolveExe: () => dummyFile,
      verifyExe: async (exePath, signal) => {
        // Exercises the exact fs.createReadStream(exe, { signal }) call that failed when exe was passed as signal.
        for await (const _chunk of fs.createReadStream(exePath, { signal })) {
          streamReadOk = true;
        }
        throw Error('verified-ok-stop-before-spawn');
      },
    });
    const res = await tracker.probe({ refresh: true, signal: ac.signal });
    assert.equal(streamReadOk, true);
    assert.equal(res.ok, false);
    assert.match(res.reason, /verified-ok-stop-before-spawn/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('composePrompt keeps active user prompt clearly separated from lagging background memory', () => {
  const laggingMemory = [
    '[Updated DSH runtime context — supersedes previous values of these sections]',
    'Background memory:',
    'Recent user messages: [{"event": 1, "prompt": "OLD_PREVIOUS_QUESTION"}]',
    '[/Updated DSH runtime context]',
  ].join('\n');
  const composed = plugin.composePrompt(laggingMemory, 'NEW_ACTIVE_QUESTION');
  const memIdx = composed.indexOf('OLD_PREVIOUS_QUESTION');
  const curHeaderIdx = composed.indexOf('[Current user message');
  const curPromptIdx = composed.indexOf('NEW_ACTIVE_QUESTION');
  assert.ok(memIdx >= 0 && curHeaderIdx > memIdx && curPromptIdx > curHeaderIdx);
});

test('openMcp retains >180 tools and prioritizes core DSH tools (read/write) ahead of alphabetical tail', async () => {
  const descriptors = [];
  for (let i = 0; i < 200; i++) {
    descriptors.push({
      name: `aaa_plugin_tool_${String(i).padStart(3, '0')}`,
      description: 'Plugin tool',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    });
  }
  descriptors.push(
    { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'write', description: 'Write file', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }
  );
  const mcp = await openMcp({ descriptors, invoke: async () => ({ content: [] }) });
  try {
    assert.equal(mcp.tools.length, 202);
    assert.equal(mcp.tools[0].name, 'read');
    assert.equal(mcp.tools[1].name, 'write');
    assert.equal(mcp.omitted.length, 0);
  } finally {
    await mcp.close();
  }
});
