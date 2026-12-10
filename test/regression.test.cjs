'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const plugin = require('../index.cjs');
const { createStatusTracker } = require('../quota.cjs');
const { openMcp, DEFAULT_MAX_DIRECT_TOOLS, SEARCH_TOOL_NAME, CALL_TOOL_NAME } = require('../mcp.cjs');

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

    const listed = await adapter.listModels('antigravity-acp');
    assert.ok(listed.length > 0);
    assert.equal('badge' in listed[0], false, 'listModels must not emit unused badge metadata');
  } finally {
    stub.dispose();
  }
});

test('apply() fails closed synchronously on invalid config.sha256 or invalid config.exe', () => {
  for (const badSha of ['', '   ', 'deadbeef', 'z'.repeat(64), null, 123, {}]) {
    const stub = createStubCtx();
    assert.throws(
      () => plugin.apply(stub.ctx, { sha256: badSha, bindingStore: null }),
      /64-character hex string/
    );
  }
  for (const badExe of [123, null, {}, 'relative/agy']) {
    const stub = createStubCtx();
    assert.throws(
      () => plugin.apply(stub.ctx, { exe: badExe, bindingStore: null }),
      /must be (?:a string|absolute)/
    );
  }
});

test('apply() boots lazily when agy is missing and reports actionable error on status probe and stream', async () => {
  const saved = {
    PATH: process.env.PATH,
    Path: process.env.Path,
    AGY_ACP_EXE: process.env.AGY_ACP_EXE,
    DSH_ACP_EXE: process.env.DSH_ACP_EXE,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    HOME: process.env.HOME,
  };
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-empty-env-'));
  const stub = createStubCtx();
  try {
    process.env.PATH = emptyDir;
    process.env.Path = emptyDir;
    delete process.env.AGY_ACP_EXE;
    delete process.env.DSH_ACP_EXE;
    process.env.LOCALAPPDATA = emptyDir;
    process.env.HOME = emptyDir;

    // Must NOT throw synchronously during apply() even when agy is not installed!
    plugin.apply(stub.ctx, { bindingStore: null });
    const adapter = stub.getAdapter();
    const statusTool = stub.getTool('antigravity_status');
    assert.ok(adapter, 'adapter should register lazily without agy installed');
    assert.ok(statusTool, 'antigravity_status tool should register lazily without agy installed');

    const statusJson = JSON.parse(await statusTool.execute({ refresh: true }, {}));
    assert.equal(statusJson.ok, false);
    assert.match(statusJson.reason, /Antigravity CLI \(agy\) not found/);

    const chunks = [];
    for await (const chunk of adapter.stream({
      model: 'gemini-4-hydrogen-medium',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }],
    })) {
      chunks.push(chunk);
    }
    const last = chunks.at(-1);
    assert.equal(last.type, 'finish');
    assert.equal(last.reason.kind, 'error');
    assert.match(last.reason.failure.message, /Antigravity CLI \(agy\) not found/);
  } finally {
    stub.dispose();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('/api/antigravity-acp/status registers via connection.fetch.register with no-store and forwards sessionId/signal', async () => {
  const stub = createStubCtx();
  let registeredRoute;
  let disposedRoute = false;
  stub.ctx.inject = (deps, cb) => {
    if (deps.includes('connection')) {
      cb({
        effect(fn) {
          stub.ctx.effect(fn);
        },
        connection: {
          fetch: {
            register(route) {
              registeredRoute = route;
              return () => { disposedRoute = true; };
            },
          },
        },
      });
    }
  };
  plugin.apply(stub.ctx, { exe: process.execPath, bindingStore: null });
  try {
    assert.ok(registeredRoute, 'status route must be registered via connection.fetch.register');
    assert.equal(registeredRoute.path, '/api/antigravity-acp/status');
    assert.deepEqual(registeredRoute.methods, ['GET']);
    assert.equal(registeredRoute.requestBody, 'buffered');

    const ac = new AbortController();
    ac.abort();
    const res = await registeredRoute.fetch({
      url: 'http://localhost/api/antigravity-acp/status?sessionId=sess-42',
      signal: ac.signal,
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.equal(typeof body, 'object');
    assert.equal(body.quotaBucketsAvailable, false);
  } finally {
    stub.dispose();
  }
  assert.equal(disposedRoute, true, 'status fetch route disposer should run on plugin cleanup');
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

test('openMcp prioritizes core and direct plugin tools within direct cap and routes overflow via search/call', async () => {
  const descriptors = [];
  for (let i = 0; i < 120; i++) {
    descriptors.push({
      name: `mcp__ext__tool_${String(i).padStart(3, '0')}`,
      description: `External MCP tool ${i} for payroll search`,
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false },
    });
  }
  descriptors.push(
    { name: 'custom_docs_tool', description: 'Custom docs', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'pwsh', description: 'PowerShell', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'write', description: 'Write file', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }
  );

  const invoked = [];
  const mcp = await openMcp({
    descriptors,
    invoke: async (name, args) => {
      invoked.push({ name, args });
      return { content: [{ type: 'text', text: `EXECUTED_${name}_${args.q || ''}` }] };
    },
  });
  try {
    assert.equal(DEFAULT_MAX_DIRECT_TOOLS, 64);
    assert.equal(mcp.tools.length, DEFAULT_MAX_DIRECT_TOOLS);
    const directNames = mcp.tools.map(t => t.name);
    // Core tools (tier 0) and direct plugin tools (tier 1) must be exposed directly
    assert.ok(directNames.includes('pwsh'));
    assert.ok(directNames.includes('read'));
    assert.ok(directNames.includes('write'));
    assert.ok(directNames.includes('custom_docs_tool'));
    assert.ok(directNames.includes(SEARCH_TOOL_NAME));
    assert.ok(directNames.includes(CALL_TOOL_NAME));
    assert.equal(mcp.deferredCount, 124 - (DEFAULT_MAX_DIRECT_TOOLS - 2));
    assert.equal(mcp.omitted.length, 0);

    // Exercise live loopback HTTP router: search + call a deferred tool
    const port = Number(mcp.declaration.args[1]);
    const token = mcp.declaration.env.find(e => e.name === 'DSH_ACP_MCP_TOKEN').value;
    const post = async body => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return res.json();
    };

    const targetDeferred = mcp.deferredNames[0];
    const searchRes = await post({ op: 'call', name: SEARCH_TOOL_NAME, args: { query: targetDeferred } });
    const parsedSearch = JSON.parse(searchRes.content[0].text);
    assert.ok(parsedSearch.tools.some(t => t.name === targetDeferred));

    const callRes = await post({ op: 'call', name: CALL_TOOL_NAME, args: { name: targetDeferred, arguments: { q: 'sample' } } });
    assert.equal(callRes.content[0].text, `EXECUTED_${targetDeferred}_sample`);
    assert.deepEqual(invoked, [{ name: targetDeferred, args: { q: 'sample' } }]);
  } finally {
    await mcp.close();
  }
});
