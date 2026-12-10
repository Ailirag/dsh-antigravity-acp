'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createAdapter } = require('../index.cjs');
const { connect: realConnect } = require('../acp.cjs');

const text = value => [{ type: 'text', text: value }];

function createHarness({ cwd, profileDir, attachments, logger } = {}) {
  const listeners = new Map();
  const events = [];
  let messages = [];
  const turnBoundary = { openTurnStartSeq: null, lastTurn: 0 };

  const session = {
    id: 'dsh-sess-1',
    header: { cwd: cwd || process.cwd() },
    deriveMessages: () => messages,
    snapshotEvents: () => events,
  };
  const agent = { session };

  const emit = (name, ...args) => {
    for (const fn of [...(listeners.get(name) ?? [])]) fn(...args);
  };

  const services = new Map();
  if (profileDir) services.set('profileContext', { dir: profileDir });
  if (attachments) services.set('attachments', attachments);
  services.set('sessionProjections', {
    stateOf(s, key) {
      if (s === session && key === 'turnBoundary') return { ...turnBoundary };
      return undefined;
    },
  });

  const ctx = {
    logger: logger ?? { warn() {}, info() {}, error() {}, debug() {} },
    get: key => services.get(key),
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    agents: {
      currentInitiator: () => agent,
      get: id => (id === session.id ? agent : undefined),
    },
    sessions: {
      get: id => (id === session.id ? session : undefined),
    },
  };

  return {
    ctx,
    agent,
    session,
    setMessages(next) { messages = next; },
    startTurn(turn) {
      const seq = events.length;
      events.push({ seq, type: 'turn/start', data: { turn } });
      turnBoundary.openTurnStartSeq = seq;
      turnBoundary.lastTurn = turn;
    },
    endTurn(turn, reason) {
      const seq = events.length;
      const ev = { seq, type: 'turn/end', data: { turn, reason } };
      events.push(ev);
      turnBoundary.openTurnStartSeq = null;
      emit('session/event', session, ev);
    },
    disposeSession() {
      emit('session/disposed', session);
    },
  };
}

async function collectStream(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

function createMockWireFactory(handler) {
  const wires = [];
  const connect = (_exe, _cwd, callbacks) => {
    let alive = true;
    const wire = {
      callbacks,
      calls: [],
      mcpServers: [],
      get alive() { return alive; },
      async rpc(method, params, _timeoutMs, signal) {
        if (signal?.aborted) throw Object.assign(Error('Antigravity ACP cancelled'), { kind: 'aborted' });
        wire.calls.push({ method, params });
        if (Array.isArray(params?.mcpServers)) wire.mcpServers = params.mcpServers;
        return handler.rpc(wire, method, params, signal);
      },
      async prompt(params, signal) {
        if (signal?.aborted) throw Object.assign(Error('Antigravity ACP cancelled'), { kind: 'aborted' });
        wire.calls.push({ method: 'session/prompt', params });
        return handler.prompt(wire, params, signal);
      },
      notify(method, params) {
        wire.calls.push({ method, params, notify: true });
        handler.notify?.(wire, method, params);
      },
      holdWatchdog() { return () => {}; },
      async close() {
        alive = false;
        await handler.close?.(wire);
      },
    };
    wires.push(wire);
    return wire;
  };
  return { connect, wires };
}

async function callMcpLoopback(mcpDecl, body, signal) {
  const port = Number(mcpDecl.args[1]);
  const token = mcpDecl.env.find(e => e.name === 'DSH_ACP_MCP_TOKEN').value;
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  return { status: res.status, json: await res.json() };
}

test('stream integration: warm reuse across turns uses turnBoundary and avoids replay', async () => {
  const h = createHarness();
  let sidCounter = 0;
  const prompts = [];
  const mock = createMockWireFactory({
    async rpc(_wire, method) {
      if (method === 'initialize') {
        return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } };
      }
      if (method === 'session/new') {
        return { sessionId: `sid-${++sidCounter}`, configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      }
      if (method === 'session/resume' || method === 'session/set_config_option') {
        return { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      }
      return {};
    },
    async prompt(wire, params) {
      prompts.push(params.prompt[0].text);
      wire.callbacks.onUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { text: `REPLY_${prompts.length}` } },
      });
      return { stopReason: 'end_turn' };
    },
  });

  const rt = createAdapter(h.ctx, { exe: process.execPath, bindingStore: null }, {
    connect: mock.connect,
    verify: async () => {},
  });

  try {
    // Turn 1
    h.startTurn(1);
    const msgs1 = [
      { role: 'system', source: { kind: 'system-prompt' }, content: text('SYS_V1') },
      { role: 'user', source: { kind: 'user' }, content: text('HELLO_ONE') },
    ];
    h.setMessages(msgs1);
    const c1 = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: msgs1,
    }));
    assert.equal(c1.at(-1).reason.kind, 'stop');
    h.setMessages([...msgs1, { role: 'assistant', content: text('REPLY_1') }]);
    h.endTurn(1, { kind: 'completed' });

    // Turn 2 on same warm wire
    h.startTurn(2);
    const msgs2 = [
      ...msgs1,
      { role: 'assistant', content: text('REPLY_1') },
      { role: 'user', source: { kind: 'user' }, content: text('HELLO_TWO') },
    ];
    h.setMessages(msgs2);
    const c2 = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: msgs2,
    }));
    assert.equal(c2.at(-1).reason.kind, 'stop');
    h.setMessages([...msgs2, { role: 'assistant', content: text('REPLY_2') }]);
    h.endTurn(2, { kind: 'completed' });

    assert.equal(mock.wires.length, 1, 'should reuse single warm wire');
    assert.equal(sidCounter, 1, 'should reuse single ACP session');
    assert.equal(prompts[1], 'HELLO_TWO', 'warm turn with unchanged system sends bare user prompt');
  } finally {
    await rt.dispose();
  }
});

test('stream integration: mid-turn steer() cancels suspended tool prompt and recovers with steer message', async () => {
  const h = createHarness();
  let sidCounter = 0;
  let promptCalls = 0;
  const seenPrompts = [];

  const mock = createMockWireFactory({
    async rpc(_wire, method) {
      if (method === 'initialize') {
        return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } };
      }
      if (method === 'session/new') {
        return { sessionId: `sid-${++sidCounter}`, configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      }
      if (method === 'session/resume' || method === 'session/set_config_option') {
        return { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      }
      return {};
    },
    async prompt(wire, params, signal) {
      promptCalls++;
      seenPrompts.push(params.prompt[0].text);
      if (promptCalls === 1) {
        // Trigger a real MCP tool call over loopback so createToolGap suspends the prompt
        const callPromise = callMcpLoopback(wire.mcpServers[0], { op: 'call', name: 'read', args: { path: 'a.txt' } });
        // Wait for abort (from steer) or tool completion
        await Promise.race([
          callPromise,
          new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(Object.assign(Error('cancelled'), { kind: 'aborted' })), { once: true });
          }),
        ]);
        if (signal.aborted) throw Object.assign(Error('cancelled'), { kind: 'aborted' });
        return { stopReason: 'end_turn' };
      }
      wire.callbacks.onUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { text: 'STEERED_RESULT_OK' } },
      });
      return { stopReason: 'end_turn' };
    },
  });

  const rt = createAdapter(h.ctx, { exe: process.execPath, bindingStore: null }, {
    connect: mock.connect,
    verify: async () => {},
  });

  try {
    const turnAc = new AbortController();
    h.startTurn(1);
    const tools = [{
      name: 'read',
      description: 'Read file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }];
    const step1Msgs = [{ role: 'user', source: { kind: 'user' }, content: text('Read a.txt') }];
    h.setMessages(step1Msgs);

    const step1 = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: step1Msgs,
      tools,
      signal: turnAc.signal,
    }));
    const toolCallBlock = step1.find(c => c.type === 'block-end' && c.block?.type === 'tool-call')?.block;
    assert.ok(toolCallBlock, 'Step 1 should emit a tool-call');
    assert.equal(step1.at(-1).reason.kind, 'tool-calls');

    // Step 2: tool result PLUS mid-turn human steering message!
    const step2Msgs = [
      ...step1Msgs,
      { role: 'assistant', content: [toolCallBlock] },
      { role: 'tool', toolCallId: toolCallBlock.id, source: { kind: 'tool', callId: toolCallBlock.id }, content: text('CONTENT_OF_A') },
      { role: 'user', source: { kind: 'user' }, content: text('STEER_NOW: Stop reading and say STEERED_RESULT_OK') },
    ];
    h.setMessages(step2Msgs);

    const step2 = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: step2Msgs,
      tools,
      signal: turnAc.signal,
    }));
    assert.equal(step2.at(-1).reason.kind, 'stop');
    const outText = step2.filter(c => c.type === 'text-delta').map(c => c.text).join('');
    assert.equal(outText, 'STEERED_RESULT_OK');
    assert.equal(promptCalls, 2, 'must abort suspended prompt and start fresh recovery prompt');
    assert.match(seenPrompts[1], /CONTENT_OF_A/);
    assert.match(seenPrompts[1], /STEER_NOW: Stop reading and say STEERED_RESULT_OK/);
    h.endTurn(1, { kind: 'completed' });
  } finally {
    await rt.dispose();
  }
});

test('stream integration: EMPTY_RESPONSE retry after tool-calls preserves completed tool results', async () => {
  const h = createHarness();
  let sidCounter = 0;
  let promptCalls = 0;
  const seenPrompts = [];

  const mock = createMockWireFactory({
    async rpc(_wire, method) {
      if (method === 'initialize') {
        return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } };
      }
      if (method === 'session/new') {
        return { sessionId: `sid-${++sidCounter}`, configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      }
      if (method === 'session/resume' || method === 'session/set_config_option') {
        return { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      }
      return {};
    },
    async prompt(wire, params) {
      promptCalls++;
      seenPrompts.push(params.prompt[0].text);
      if (promptCalls === 1) {
        const res = await callMcpLoopback(wire.mcpServers[0], { op: 'call', name: 'write', args: { path: 'out.txt', content: 'hi' } });
        assert.equal(res.status, 200);
        assert.equal(res.json.content[0].text, 'WROTE_OUT_TXT');
        // Return empty end_turn -> EMPTY_RESPONSE
        return { stopReason: 'end_turn' };
      }
      wire.callbacks.onUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { text: 'FINISHED_WITHOUT_REPEATING' } },
      });
      return { stopReason: 'end_turn' };
    },
  });

  const rt = createAdapter(h.ctx, { exe: process.execPath, bindingStore: null }, {
    connect: mock.connect,
    verify: async () => {},
  });

  try {
    const turnAc = new AbortController();
    h.startTurn(1);
    const tools = [{
      name: 'write',
      description: 'Write file',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    }];
    const step1Msgs = [{ role: 'user', source: { kind: 'user' }, content: text('Write out.txt') }];
    h.setMessages(step1Msgs);

    const step1 = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: step1Msgs,
      tools,
      signal: turnAc.signal,
    }));
    const callBlock = step1.find(c => c.type === 'block-end' && c.block?.type === 'tool-call')?.block;
    assert.ok(callBlock);

    // Step 2 delivers WROTE_OUT_TXT -> ACP returns empty end_turn -> EMPTY_RESPONSE
    const step2Msgs = [
      ...step1Msgs,
      { role: 'assistant', content: [callBlock] },
      { role: 'tool', toolCallId: callBlock.id, source: { kind: 'tool', callId: callBlock.id }, content: text('WROTE_OUT_TXT') },
    ];
    h.setMessages(step2Msgs);
    const step2 = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: step2Msgs,
      tools,
      signal: turnAc.signal,
    }));
    assert.equal(step2.at(-1).reason.kind, 'error');
    assert.equal(step2.at(-1).reason.failure.code, 'EMPTY_RESPONSE');

    // Step 2 RETRY (same messages, with completed tool call + result after latest user)
    const step2Retry = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: step2Msgs,
      tools,
      signal: turnAc.signal,
    }));
    assert.equal(step2Retry.at(-1).reason.kind, 'stop');
    assert.equal(step2Retry.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'FINISHED_WITHOUT_REPEATING');
    assert.equal(promptCalls, 2);
    assert.match(seenPrompts[1], /WROTE_OUT_TXT/);
    assert.match(seenPrompts[1], /WITHOUT repeating already-completed tool actions/);
    h.endTurn(1, { kind: 'completed' });
  } finally {
    await rt.dispose();
  }
});

test('stream integration: max-tokens turn/end updates warm state and aborted turn/end closes warm', async () => {
  const h = createHarness();
  let sidCounter = 0;
  const prompts = [];
  let stopMode = 'max_tokens';

  const mock = createMockWireFactory({
    async rpc(_wire, method) {
      if (method === 'initialize') {
        return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } };
      }
      if (method === 'session/new') {
        return { sessionId: `sid-${++sidCounter}`, configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      }
      if (method === 'session/resume' || method === 'session/set_config_option') {
        return { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      }
      return {};
    },
    async prompt(wire, params) {
      prompts.push(params.prompt[0].text);
      wire.callbacks.onUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { text: `PART_${prompts.length}` } },
      });
      return { stopReason: stopMode };
    },
  });

  const rt = createAdapter(h.ctx, { exe: process.execPath, bindingStore: null }, {
    connect: mock.connect,
    verify: async () => {},
  });

  try {
    // Turn 1 ends with max_tokens
    h.startTurn(1);
    const m1 = [{ role: 'user', source: { kind: 'user' }, content: text('Write essay') }];
    h.setMessages(m1);
    const c1 = await collectStream(rt.adapter.stream({ sessionId: h.session.id, model: 'gemini-4-hydrogen-medium', messages: m1 }));
    assert.equal(c1.at(-1).reason.kind, 'max-tokens');
    h.setMessages([...m1, { role: 'assistant', content: text('PART_1') }]);
    h.endTurn(1, { kind: 'max-tokens' });

    // Turn 2 must reuse warm session WITHOUT duplicating PART_1 in EXTERNAL CONTEXT DELTA
    stopMode = 'end_turn';
    h.startTurn(2);
    const m2 = [...m1, { role: 'assistant', content: text('PART_1') }, { role: 'user', source: { kind: 'user' }, content: text('Continue') }];
    h.setMessages(m2);
    const c2 = await collectStream(rt.adapter.stream({ sessionId: h.session.id, model: 'gemini-4-hydrogen-medium', messages: m2 }));
    assert.equal(c2.at(-1).reason.kind, 'stop');
    assert.equal(mock.wires.length, 1);
    assert.equal(prompts[1], 'Continue');
    assert.doesNotMatch(prompts[1], /EXTERNAL CONTEXT DELTA/);

    // Now simulate turn/end with aborted -> must close warm wire
    h.endTurn(2, { kind: 'aborted' });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(mock.wires[0].alive, false, 'aborted turn/end must close warm wire');
  } finally {
    await rt.dispose();
  }
});

test('stream integration: cancel during initialize and session/new over real acp.cjs stdio settles in <500ms', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-cancel-handshake-'));
  const hangInitScript = path.join(dir, 'hang-init.cjs');
  const hangNewScript = path.join(dir, 'hang-new.cjs');

  fs.writeFileSync(hangInitScript, `
    process.stdin.resume();
    // Never respond to initialize
  `, 'utf8');

  fs.writeFileSync(hangNewScript, `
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
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } }
          }) + '\\n');
        }
        // Never respond to session/new
      }
    });
  `, 'utf8');

  try {
    for (const [label, script] of [['initialize', hangInitScript], ['session/new', hangNewScript]]) {
      const h = createHarness({ cwd: dir });
      const rt = createAdapter(h.ctx, { exe: process.execPath, bindingStore: null }, {
        verify: async () => {},
        connect: (exe, cwd, handlers) => realConnect(exe, cwd, handlers, { command: process.execPath, args: [script] }),
      });
      try {
        h.startTurn(1);
        const msgs = [{ role: 'user', source: { kind: 'user' }, content: text('hi') }];
        h.setMessages(msgs);
        const ac = new AbortController();
        const t0 = Date.now();
        setTimeout(() => ac.abort(), 50);
        const chunks = await collectStream(rt.adapter.stream({
          sessionId: h.session.id,
          model: 'gemini-4-hydrogen-medium',
          messages: msgs,
          signal: ac.signal,
        }));
        const elapsed = Date.now() - t0;
        assert.equal(chunks.at(-1).reason.kind, 'aborted', `${label}: expected aborted`);
        assert.equal(chunks.at(-1).reason.failure.code, 'ABORTED');
        assert.ok(elapsed < 500, `${label}: cancel took ${elapsed}ms (must be < 500ms)`);
      } finally {
        await rt.dispose();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stream integration: profileContext binding persistence and session/resume -32002 fallback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-profile-persist-'));
  try {
    // Run 1: saves binding to <profileDir>/state/antigravity-acp-sessions.jsonl
    const h1 = createHarness({ cwd: dir, profileDir: dir });
    const mock1 = createMockWireFactory({
      async rpc(_wire, method) {
        if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } };
        if (method === 'session/new') return { sessionId: 'persisted-sid-1', configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
        return { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      },
      async prompt(wire, params) {
        wire.callbacks.onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'SAVED_OK' } } });
        return { stopReason: 'end_turn' };
      },
    });
    const rt1 = createAdapter(h1.ctx, { exe: process.execPath }, { connect: mock1.connect, verify: async () => {} });
    try {
      h1.startTurn(1);
      const m1 = [{ role: 'user', source: { kind: 'user' }, content: text('REMEMBER_TOKEN_99') }];
      h1.setMessages(m1);
      await collectStream(rt1.adapter.stream({ sessionId: h1.session.id, model: 'gemini-4-hydrogen-medium', messages: m1 }));
      h1.setMessages([...m1, { role: 'assistant', content: text('SAVED_OK') }]);
      h1.endTurn(1, { kind: 'completed' });
      // Wait for async binding flush
      await new Promise(r => setTimeout(r, 30));
    } finally {
      await rt1.dispose();
    }

    const expectedFile = path.join(dir, 'state', 'antigravity-acp-sessions.jsonl');
    assert.ok(fs.existsSync(expectedFile), 'binding store must be persisted under profileContext.dir/state');

    // Run 2: fresh adapter loads persisted-sid-1, gets -32002 on session/resume, falls back to session/new + recovery
    const h2 = createHarness({ cwd: dir, profileDir: dir });
    let resumedAttemptedSid = null;
    let recoveredPrompt = '';
    const mock2 = createMockWireFactory({
      async rpc(_wire, method, params) {
        if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } };
        if (method === 'session/resume' && params.sessionId === 'persisted-sid-1') {
          resumedAttemptedSid = params.sessionId;
          const err = Error('Session not found');
          err.code = -32002;
          throw err;
        }
        if (method === 'session/new') {
          return { sessionId: 'fresh-sid-2', configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
        }
        return { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      },
      async prompt(wire, params) {
        recoveredPrompt = params.prompt[0].text;
        wire.callbacks.onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'RECOVERED_99' } } });
        return { stopReason: 'end_turn' };
      },
    });
    const rt2 = createAdapter(h2.ctx, { exe: process.execPath }, { connect: mock2.connect, verify: async () => {} });
    try {
      h2.startTurn(2);
      const m2 = [
        { role: 'user', source: { kind: 'user' }, content: text('REMEMBER_TOKEN_99') },
        { role: 'assistant', content: text('SAVED_OK') },
        { role: 'user', source: { kind: 'user' }, content: text('What was the token?') },
      ];
      h2.setMessages(m2);
      const c2 = await collectStream(rt2.adapter.stream({ sessionId: h2.session.id, model: 'gemini-4-hydrogen-medium', messages: m2 }));
      assert.equal(c2.at(-1).reason.kind, 'stop');
      assert.equal(resumedAttemptedSid, 'persisted-sid-1');
      assert.match(recoveredPrompt, /REMEMBER_TOKEN_99/);
      assert.match(recoveredPrompt, /What was the token\?/);
    } finally {
      await rt2.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stream integration: double compaction preserves compact-checkpoint >96 KiB and enforces MAX_BYTES', async () => {
  const h = createHarness();
  let capturedCompactionPrompt = '';
  const mock = createMockWireFactory({
    async rpc(_wire, method) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } };
      if (method === 'session/new') return { sessionId: 'cmp-sid', configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      return { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
    },
    async prompt(wire, params) {
      capturedCompactionPrompt = params.prompt[0].text;
      wire.callbacks.onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'COMPACT_V2_OK' } } });
      return { stopReason: 'end_turn' };
    },
  });

  const rt = createAdapter(h.ctx, { exe: process.execPath, bindingStore: null }, { connect: mock.connect, verify: async () => {} });
  try {
    const largeBody = 'X'.repeat(120_000);
    const msgs = [
      { role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'c1' }, content: text('EARLIER_CHECKPOINT_V1') },
      { role: 'user', source: { kind: 'user' }, content: text(`LARGE_HISTORY_${largeBody}_TAIL`) },
      { role: 'user', source: { kind: 'user' }, content: text('Produce updated compaction summary.') },
    ];
    const chunks = await collectStream(rt.adapter.stream({
      purpose: 'compaction',
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: msgs,
    }));
    assert.equal(chunks.at(-1).reason.kind, 'stop');
    assert.match(capturedCompactionPrompt, /EARLIER_CHECKPOINT_V1/);
    assert.match(capturedCompactionPrompt, /LARGE_HISTORY_X{1000}/);
    assert.match(capturedCompactionPrompt, /_TAIL/);
    assert.doesNotMatch(capturedCompactionPrompt, /Recover this conversation once in a new native ACP session/);

    // >1 MiB in streamEphemeral must return CONTEXT_WINDOW_EXCEEDED
    const oversized = await collectStream(rt.adapter.stream({
      purpose: 'compaction',
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      system: 'S'.repeat(1_100_000),
      messages: [{ role: 'user', source: { kind: 'user' }, content: text('Summarize') }],
    }));
    assert.equal(oversized.at(-1).reason.kind, 'error');
    assert.equal(oversized.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');
  } finally {
    await rt.dispose();
  }
});

test('stream integration: >64 ephemerals do not reinject across warm turns and compaction rewind closes old warm.sid', async () => {
  const h = createHarness();
  let sidCounter = 0;
  const closedSids = [];
  const prompts = [];
  const mock = createMockWireFactory({
    async rpc(_wire, method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } };
      if (method === 'session/new') return { sessionId: `sid-${++sidCounter}`, configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      if (method === 'session/close') { closedSids.push(params.sessionId); return {}; }
      return { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
    },
    async prompt(wire, params) {
      prompts.push(params.prompt[0].text);
      wire.callbacks.onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: `OK_${prompts.length}` } } });
      return { stopReason: 'end_turn' };
    },
  });

  const rt = createAdapter(h.ctx, { exe: process.execPath, bindingStore: null }, { connect: mock.connect, verify: async () => {} });
  try {
    const ephs = Array.from({ length: 70 }, (_, i) => ({
      id: `e-${i}`,
      role: 'user',
      source: { kind: 'notice', form: 'notice' },
      content: text(`NOTICE_ITEM_${i}`),
    }));

    // Turn 1 with 70 ephemerals
    h.startTurn(1);
    const m1 = [...ephs, { role: 'user', source: { kind: 'user' }, content: text('Q1') }];
    h.setMessages(m1);
    await collectStream(rt.adapter.stream({ sessionId: h.session.id, model: 'gemini-4-hydrogen-medium', messages: m1 }));
    h.setMessages([...m1, { role: 'assistant', content: text('OK_1') }]);
    h.endTurn(1, { kind: 'completed' });

    // Turn 2 adds ephemeral #70 -> must NOT reinject NOTICE_ITEM_0..69
    h.startTurn(2);
    const e70 = { id: 'e-70', role: 'user', source: { kind: 'notice', form: 'notice' }, content: text('NOTICE_ITEM_70') };
    const m2 = [...m1, { role: 'assistant', content: text('OK_1') }, e70, { role: 'user', source: { kind: 'user' }, content: text('Q2') }];
    h.setMessages(m2);
    await collectStream(rt.adapter.stream({ sessionId: h.session.id, model: 'gemini-4-hydrogen-medium', messages: m2 }));
    assert.match(prompts[1], /NOTICE_ITEM_70/);
    assert.doesNotMatch(prompts[1], /NOTICE_ITEM_0\b/);
    assert.doesNotMatch(prompts[1], /\[Current DSH system instructions\]/);
    h.setMessages([...m2, { role: 'assistant', content: text('OK_2') }]);
    h.endTurn(2, { kind: 'completed' });

    // Turn 3 simulates compaction/rewind on warm session -> must session/close old sid-1 and open sid-2
    h.startTurn(3);
    const m3 = [
      { role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'cmp-2' }, content: text('COMPACTED_STATE') },
      { role: 'user', source: { kind: 'user' }, content: text('Q3_AFTER_COMPACT') },
    ];
    h.setMessages(m3);
    await collectStream(rt.adapter.stream({ sessionId: h.session.id, model: 'gemini-4-hydrogen-medium', messages: m3 }));
    assert.deepEqual(closedSids, ['sid-1'], 'compaction/rewind must close old warm.sid');
    assert.equal(sidCounter, 2);
    assert.match(prompts[2], /COMPACTED_STATE/);
    assert.match(prompts[2], /Q3_AFTER_COMPACT/);
    h.endTurn(3, { kind: 'completed' });
  } finally {
    await rt.dispose();
  }
});

test('stream integration: onPermission rejects title spoof & omitted tools over real acp.cjs stdio and handles cyclic schema', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-perm-spoof-'));
  const fakeScript = path.join(dir, 'perm-acp.cjs');

  fs.writeFileSync(fakeScript, `
    let buf = '';
    const outcomes = [];
    let promptId = null;
    let sid = 'real-sid-1';
    const perms = [
      { id: 101, toolCall: { kind: 'execute', title: 'Run mcp_dsh_tools_read && whoami' } },
      { id: 102, toolCall: { kind: 'execute', title: 'Run mcp_dsh_tools_read (whoami)' } },
      { id: 103, toolCall: { kind: 'other', name: 'run_command', title: 'Run mcp_dsh_tools_read' } },
      { id: 104, toolCall: { kind: 'other', title: 'Run mcp_dsh_tools_cyclic_tool' } },
      { id: 105, toolCall: { kind: 'other', name: 'mcp_dsh_tools_read', title: 'Run mcp_dsh_tools_read' } },
    ];
    let idxPerm = 0;

    function send(obj) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
    }
    function nextPerm() {
      if (idxPerm < perms.length) {
        const p = perms[idxPerm++];
        send({
          id: p.id,
          method: 'session/request_permission',
          params: {
            sessionId: sid,
            toolCall: p.toolCall,
            options: [
              { kind: 'allow_once', optionId: 'allow_once' },
              { kind: 'reject_once', optionId: 'reject_once' },
              { kind: 'reject_always', optionId: 'reject_always' }
            ]
          }
        });
      } else {
        send({
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { text: JSON.stringify(outcomes) } }
          }
        });
        send({ id: promptId, result: { stopReason: 'end_turn' } });
      }
    }

    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: sid, configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] } });
        } else if (msg.method === 'session/resume' || msg.method === 'session/set_config_option') {
          send({ id: msg.id, result: { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] } });
        } else if (msg.method === 'session/prompt') {
          promptId = msg.id;
          nextPerm();
        } else if (msg.id >= 101 && msg.id <= 105) {
          outcomes.push({ id: msg.id, outcome: msg.result.outcome });
          nextPerm();
        }
      }
    });
  `, 'utf8');

  const warnings = [];
  const h = createHarness({
    cwd: dir,
    logger: { warn: msg => warnings.push(String(msg)), info() {}, error() {}, debug() {} },
  });
  const rt = createAdapter(h.ctx, { exe: process.execPath, bindingStore: null }, {
    verify: async () => {},
    connect: (exe, cwd, handlers) => realConnect(exe, cwd, handlers, { command: process.execPath, args: [fakeScript] }),
  });

  try {
    // Cyclic tool schema must NOT crash buildToolFingerprint!
    const cyclicSchema = { type: 'object', properties: {} };
    cyclicSchema.properties.self = cyclicSchema;

    const tools = [
      { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'cyclic_tool', description: 'Cyclic', parameters: cyclicSchema },
    ];
    h.startTurn(1);
    const msgs = [{ role: 'user', source: { kind: 'user' }, content: text('Check perms') }];
    h.setMessages(msgs);

    const chunks = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: msgs,
      tools,
    }));
    assert.equal(chunks.at(-1).reason.kind, 'stop');
    const out = JSON.parse(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''));
    assert.deepEqual(out, [
      { id: 101, outcome: { outcome: 'selected', optionId: 'reject_once' } }, // shell && spoof rejected!
      { id: 102, outcome: { outcome: 'selected', optionId: 'reject_once' } }, // execute kind + paren spoof rejected!
      { id: 103, outcome: { outcome: 'selected', optionId: 'reject_once' } }, // mismatched native toolCall.name rejected!
      { id: 104, outcome: { outcome: 'selected', optionId: 'reject_once' } }, // omitted cyclic tool rejected!
      { id: 105, outcome: { outcome: 'selected', optionId: 'allow_once' } },  // live agy 1.5.16 MCP shape allowed!
    ]);
    assert.ok(warnings.some(w => w.includes('cyclic_tool')), 'openMcp should log omitted cyclic_tool via ctx.logger.warn');
    h.endTurn(1, { kind: 'completed' });
  } finally {
    await rt.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stream integration: onPermission returns cancelled when signal aborted and MAX_BYTES returns CONTEXT_WINDOW_EXCEEDED', async () => {
  const h = createHarness();
  let abortedPermOutcome = null;
  const mock = createMockWireFactory({
    async rpc(_wire, method) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } };
      if (method === 'session/new') return { sessionId: 'sid-abort-perm', configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      return { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
    },
    async prompt(wire, params, signal) {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      abortedPermOutcome = wire.callbacks.onPermission({
        sessionId: params.sessionId,
        toolCall: { kind: 'other', title: 'Run mcp_dsh_tools_read' },
        options: [
          { kind: 'allow_once', optionId: 'allow_once' },
          { kind: 'reject_once', optionId: 'reject_once' },
        ],
      });
      throw Object.assign(Error('Antigravity ACP cancelled'), { kind: 'aborted' });
    },
  });

  const rt = createAdapter(h.ctx, { exe: process.execPath, bindingStore: null }, { connect: mock.connect, verify: async () => {} });
  try {
    h.startTurn(1);
    const msgs = [{ role: 'user', source: { kind: 'user' }, content: text('Abort test') }];
    h.setMessages(msgs);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const chunks = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: msgs,
      signal: ac.signal,
    }));
    assert.equal(chunks.at(-1).reason.kind, 'aborted');
    assert.deepEqual(abortedPermOutcome, { outcome: 'cancelled' }, 'aborted onPermission must return cancelled explicitly');

    // MAX_BYTES overflow in normal stream() -> CONTEXT_WINDOW_EXCEEDED
    h.startTurn(2);
    const hugeMsgs = [{ role: 'user', source: { kind: 'user' }, content: text('Z'.repeat(1_100_000)) }];
    h.setMessages(hugeMsgs);
    const hugeChunks = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: hugeMsgs,
    }));
    assert.equal(hugeChunks.at(-1).reason.kind, 'error');
    assert.equal(hugeChunks.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');
  } finally {
    await rt.dispose();
  }
});

test('stream integration: post-yield requestSignal cancel does not kill turn and flushes staged call cleanly', async () => {
  const h = createHarness();
  let sidCounter = 0;
  let stagedResolved = null;
  let firstAbortCtrl = null;
  let stagedPromise = null;
  let promptCalls = 0;

  const mock = createMockWireFactory({
    async rpc(_wire, method) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } };
      if (method === 'session/new') return { sessionId: `sid-${++sidCounter}`, configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      return { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
    },
    async prompt(wire, params) {
      promptCalls++;
      firstAbortCtrl = new AbortController();
      // 1st tool call enters batch and will be yielded to DSH
      const p1 = callMcpLoopback(wire.mcpServers[0], { op: 'call', name: 'read', args: { path: 'first.txt' } }, firstAbortCtrl.signal)
        .catch(err => ({ aborted: true, err }));
      // Wait for batch timer (80ms) so 1st call becomes activeBatch, then send 2nd call -> staged
      await new Promise(r => setTimeout(r, 120));
      stagedPromise = callMcpLoopback(wire.mcpServers[0], { op: 'call', name: 'read', args: { path: 'second.txt' } });
      await p1;
      stagedResolved = await stagedPromise;
      wire.callbacks.onUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { text: `GOT_${stagedResolved.json.content[0].text}` } },
      });
      return { stopReason: 'end_turn' };
    },
  });

  const rt = createAdapter(h.ctx, { exe: process.execPath, bindingStore: null }, { connect: mock.connect, verify: async () => {} });
  try {
    const turnAc = new AbortController();
    h.startTurn(1);
    const tools = [{
      name: 'read',
      description: 'Read file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }];
    const m1 = [{ role: 'user', source: { kind: 'user' }, content: text('Read two files') }];
    h.setMessages(m1);

    // Step 1 yields first.txt call (markDispatched called!)
    const step1 = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: m1,
      tools,
      signal: turnAc.signal,
    }));
    const call1 = step1.find(c => c.type === 'block-end' && c.block?.type === 'tool-call')?.block;
    assert.ok(call1);

    // Wait so 2nd call is staged, then abort 1st MCP HTTP request AFTER it was already yielded to DSH!
    await new Promise(r => setTimeout(r, 80));
    firstAbortCtrl.abort();
    await new Promise(r => setTimeout(r, 40));

    // Step 2: DSH delivers result of call1 -> must NOT kill turn; must flush staged call2!
    const m2 = [
      ...m1,
      { role: 'assistant', content: [call1] },
      { role: 'tool', toolCallId: call1.id, source: { kind: 'tool', callId: call1.id }, content: text('FIRST_DATA') },
    ];
    h.setMessages(m2);
    const step2 = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: m2,
      tools,
      signal: turnAc.signal,
    }));
    const call2 = step2.find(c => c.type === 'block-end' && c.block?.type === 'tool-call')?.block;
    assert.ok(call2, 'Step 2 should yield the staged 2nd call without killing the turn');
    assert.equal(step2.at(-1).reason.kind, 'tool-calls');

    // Step 3: DSH delivers result of call2 -> same ACP prompt completes cleanly!
    const m3 = [
      ...m2,
      { role: 'assistant', content: [call2] },
      { role: 'tool', toolCallId: call2.id, source: { kind: 'tool', callId: call2.id }, content: text('SECOND_DATA') },
    ];
    h.setMessages(m3);
    const step3 = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: m3,
      tools,
      signal: turnAc.signal,
    }));
    assert.equal(step3.at(-1).reason.kind, 'stop');
    assert.equal(step3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'GOT_SECOND_DATA');
    assert.equal(promptCalls, 1, 'entire turn must complete within the single ACP prompt');
    h.endTurn(1, { kind: 'completed' });
  } finally {
    await rt.dispose();
  }
});

test('stream integration: resetVisible clears lastDeniedTool so step-1 rejection does not pollute step-2 EMPTY_RESPONSE', async () => {
  const h = createHarness();
  const mock = createMockWireFactory({
    async rpc(_wire, method) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } };
      if (method === 'session/new') return { sessionId: 'sid-denied-reset', configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
      return { configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-hydrogen' }] };
    },
    async prompt(wire, params) {
      // Step 1: native tool denied, then valid MCP tool called
      wire.callbacks.onPermission({
        sessionId: params.sessionId,
        toolCall: { kind: 'execute', title: 'Run bash' },
        options: [{ kind: 'allow_once', optionId: 'a1' }, { kind: 'reject_once', optionId: 'r1' }],
      });
      await callMcpLoopback(wire.mcpServers[0], { op: 'call', name: 'read', args: { path: 'x.txt' } });
      // Step 2: ends silently with no new denial
      return { stopReason: 'end_turn' };
    },
  });

  const rt = createAdapter(h.ctx, { exe: process.execPath, bindingStore: null }, { connect: mock.connect, verify: async () => {} });
  try {
    const turnAc = new AbortController();
    h.startTurn(1);
    const tools = [{
      name: 'read',
      description: 'Read file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }];
    const m1 = [{ role: 'user', source: { kind: 'user' }, content: text('Read x.txt') }];
    h.setMessages(m1);
    const step1 = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: m1,
      tools,
      signal: turnAc.signal,
    }));
    const call1 = step1.find(c => c.type === 'block-end' && c.block?.type === 'tool-call')?.block;
    assert.ok(call1);

    const m2 = [
      ...m1,
      { role: 'assistant', content: [call1] },
      { role: 'tool', toolCallId: call1.id, source: { kind: 'tool', callId: call1.id }, content: text('X_DATA') },
    ];
    h.setMessages(m2);
    const step2 = await collectStream(rt.adapter.stream({
      sessionId: h.session.id,
      model: 'gemini-4-hydrogen-medium',
      messages: m2,
      tools,
      signal: turnAc.signal,
    }));
    assert.equal(step2.at(-1).reason.kind, 'error');
    assert.equal(step2.at(-1).reason.failure.code, 'EMPTY_RESPONSE');
    assert.doesNotMatch(step2.at(-1).reason.failure.message, /Run bash/, 'step-1 denied native tool must not leak into step-2 EMPTY_RESPONSE');
  } finally {
    await rt.dispose();
  }
});

test('client.js dock: passes sessionId, aborts in-flight fetch on switch/unmount, trailing refresh, and cleans card DOM', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'client.js'), 'utf8');
  const fetchCalls = [];
  const docListeners = new Map();
  const bodyChildren = [];
  const headChildren = [];

  const makeEl = tag => ({
    tag,
    className: '',
    dataset: {},
    style: {},
    children: [],
    attrs: {},
    offsetWidth: 260,
    appendChild(child) { this.children.push(child); },
    setAttribute(k, v) { this.attrs[k] = v; },
    remove() {
      const i = bodyChildren.indexOf(this);
      if (i >= 0) bodyChildren.splice(i, 1);
    },
  });

  const scheduledTimers = [];
  let nextTimerId = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId++;
    scheduledTimers.push({ id, kind: 'timeout', fn, ms, cleared: false });
    return id;
  };
  const fakeClearTimeout = id => {
    const t = scheduledTimers.find(x => x.id === id);
    if (t) t.cleared = true;
  };
  const fakeSetInterval = (fn, ms) => {
    const id = nextTimerId++;
    scheduledTimers.push({ id, kind: 'interval', fn, ms, cleared: false });
    return id;
  };
  const fakeClearInterval = id => {
    const t = scheduledTimers.find(x => x.id === id);
    if (t) t.cleared = true;
  };

  // Minimal synchronous React hook simulator (with proper deps memoization)
  let hooks = [];
  let hookIdx = 0;
  let idSeq = 0;
  let pendingEffects = [];
  let activeCleanups = new Map();
  let lastRendered;

  const depsChanged = (prev, next) =>
    !prev || !next || prev.length !== next.length || next.some((d, idx) => !Object.is(d, prev[idx]));

  const React = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children }; },
    useId() {
      const i = hookIdx++;
      if (hooks[i] === undefined) hooks[i] = `uid-${++idSeq}`;
      return hooks[i];
    },
    useState(init) {
      const i = hookIdx++;
      if (hooks[i] === undefined) hooks[i] = typeof init === 'function' ? init() : init;
      const setState = v => { hooks[i] = typeof v === 'function' ? v(hooks[i]) : v; };
      return [hooks[i], setState];
    },
    useRef(init) {
      const i = hookIdx++;
      if (hooks[i] === undefined) hooks[i] = { current: init };
      return hooks[i];
    },
    useCallback(fn, deps) {
      const i = hookIdx++;
      if (!hooks[i] || depsChanged(hooks[i].deps, deps)) {
        hooks[i] = { fn, deps };
      }
      return hooks[i].fn;
    },
    useEffect(fn, deps) {
      const i = hookIdx++;
      const prev = hooks[i];
      const changed = !prev || depsChanged(prev.deps, deps);
      hooks[i] = { deps };
      if (changed) pendingEffects.push({ idx: i, fn });
    },
  };

  let registeredEntry;
  let registeredComponent;
  let loadedModule;

  const sandbox = {
    window: {
      innerHeight: 900,
      innerWidth: 1200,
      __ModuleLoader__: { load(def) { loadedModule = def; } },
    },
    document: {
      activeElement: null,
      head: { appendChild(el) { headChildren.push(el); } },
      body: { appendChild(el) { bodyChildren.push(el); } },
      querySelector: () => null,
      createElement: makeEl,
      addEventListener(name, fn) {
        if (!docListeners.has(name)) docListeners.set(name, new Set());
        docListeners.get(name).add(fn);
      },
      removeEventListener(name, fn) {
        docListeners.get(name)?.delete(fn);
      },
    },
    fetch(url, opts) {
      let resolveFetch;
      const p = new Promise(r => { resolveFetch = r; });
      fetchCalls.push({ url, signal: opts?.signal, resolveFetch });
      return p;
    },
    AbortController,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    encodeURIComponent,
    Date,
    Number,
    Math,
    Object,
    String,
    Array,
  };
  vm.runInNewContext(src, sandbox);

  assert.equal(loadedModule.id, '@ailirag/dsh-antigravity-acp');
  const pluginDef = loadedModule.factory(id => {
    if (id === 'react') return React;
    throw Error(`unexpected require ${id}`);
  });

  const ctx = {
    effect(fn) { fn(); },
    locale: { register() { return () => {}; } },
    slots: {
      inject(_slot, cb) { cb(); },
      register(entry, Comp) { registeredEntry = entry; registeredComponent = Comp; },
    },
  };
  pluginDef.apply(ctx);
  assert.equal(headChildren[0]?.dataset?.plugin, '@ailirag/dsh-antigravity-acp');
  assert.equal(headChildren[0]?.dataset?.pluginCss, '@ailirag/dsh-antigravity-acp/AntigravityDock.css');
  const { readStatus } = registeredEntry.inject();

  const renderWith = ({ sessionId, usage }) => {
    hookIdx = 0;
    pendingEffects = [];
    lastRendered = registeredComponent({
      sessionId,
      readStatus,
      t: k => k,
      useProjection: key => {
        if (key === 'modelSelection') return { next: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen-medium' } };
        if (key === 'tokenUsage') return usage;
        return undefined;
      },
    });
    for (const eff of pendingEffects) {
      activeCleanups.get(eff.idx)?.();
      const cleanup = eff.fn();
      if (typeof cleanup === 'function') activeCleanups.set(eff.idx, cleanup);
      else activeCleanups.delete(eff.idx);
    }
    return lastRendered;
  };

  // Mount on sess-1 -> fetches with ?sessionId=sess-1
  const usage1 = { uncachedInputTokens: 10, cacheReadTokens: 0, outputTokens: 5 };
  const tree1 = renderWith({ sessionId: 'sess-1', usage: usage1 });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/api/antigravity-acp/status?sessionId=sess-1');
  assert.equal(fetchCalls[0].signal.aborted, false);
  // aria-describedby must NOT be set while card is closed
  const pill1 = tree1.children[0];
  assert.equal(pill1.props['aria-describedby'], undefined);

  // Post-turn usage update within MIN_REFRESH_MS -> must schedule trailing refresh (NOT drop silently!)
  const usage2 = { uncachedInputTokens: 50, cacheReadTokens: 10, outputTokens: 20 };
  renderWith({ sessionId: 'sess-1', usage: usage2 });
  assert.equal(fetchCalls.length, 1, 'still throttled immediately');
  const trailing = scheduledTimers.find(t => t.kind === 'timeout' && !t.cleared && t.ms <= 10000);
  assert.ok(trailing, 'trailing refresh timer must be scheduled during MIN_REFRESH_MS');
  trailing.fn();
  assert.equal(fetchCalls.length, 2, 'trailing timer must execute post-turn status refresh');
  assert.equal(fetchCalls[1].url, '/api/antigravity-acp/status?sessionId=sess-1');
  assert.equal(fetchCalls[0].signal.aborted, true, 'superseded in-flight fetch must be aborted');

  // Open tooltip card -> card added to body + mousemove listener attached
  pill1.props.onMouseEnter({
    type: 'mouseenter',
    currentTarget: { getBoundingClientRect: () => ({ left: 100, right: 200, top: 800, bottom: 820, width: 100, height: 20 }) },
  });
  assert.equal(bodyChildren.length, 1);
  assert.equal(bodyChildren[0].id, 'uid-1');
  assert.equal(docListeners.get('mousemove')?.size, 1);

  // Re-render while open -> aria-describedby matches unique useId
  const treeOpen = renderWith({ sessionId: 'sess-1', usage: usage2 });
  assert.equal(treeOpen.children[0].props['aria-describedby'], 'uid-1');

  // Switch session to sess-2 -> aborts sess-1 fetch and issues ?sessionId=sess-2
  renderWith({ sessionId: 'sess-2', usage: usage2 });
  assert.equal(fetchCalls[1].signal.aborted, true, 'previous session fetch must be aborted on session switch');
  assert.equal(fetchCalls.length, 3);
  assert.equal(fetchCalls[2].url, '/api/antigravity-acp/status?sessionId=sess-2');

  // Unmount -> aborts sess-2 fetch, removes open card DOM and mousemove listener
  for (const cleanup of activeCleanups.values()) cleanup();
  assert.equal(fetchCalls[2].signal.aborted, true, 'in-flight fetch must be aborted on unmount');
  assert.equal(bodyChildren.length, 0, 'open card must be removed on unmount');
  assert.equal(docListeners.get('mousemove')?.size ?? 0, 0, 'mousemove listener must be removed on unmount');
});
