'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const test = require('node:test');
const {
  openMcp,
  DEFAULT_MAX_DIRECT_TOOLS,
  MAX_SEARCH_RESPONSE_BYTES,
  SEARCH_TOOL_NAME,
  CALL_TOOL_NAME,
  summarizeNamespaces,
} = require('../mcp.cjs');

async function postMcp(mcp, body) {
  const port = Number(mcp.declaration.args[1]);
  const token = mcp.declaration.env.find(e => e.name === 'DSH_ACP_MCP_TOKEN').value;
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
  return res.json();
}

test('DEFAULT_MAX_DIRECT_TOOLS is 64, logs omitted tools via logger, and summarizes underscore namespaces', async () => {
  assert.equal(DEFAULT_MAX_DIRECT_TOOLS, 64);

  const summary = summarizeNamespaces([
    { name: 'mcp__my_custom_server__alpha' },
    { name: 'mcp__my_custom_server__beta' },
    { name: 'mcp__docs-lite__search' },
    { name: 'custom_helper' },
  ]);
  assert.match(summary, /mcp__my_custom_server \(2\)/);
  assert.match(summary, /mcp__docs-lite \(1\)/);
  assert.match(summary, /custom \(1\)/);

  const warnings = [];
  const cyclic = { type: 'object', properties: {} };
  cyclic.properties.self = cyclic;

  const descriptors = [
    { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } },
    { name: 'bad_cyclic', description: 'Broken', inputSchema: cyclic },
    { name: 'bad_primitive', description: 'Broken', inputSchema: { type: 'string' } },
  ];
  for (let i = 0; i < 70; i++) {
    descriptors.push({
      name: `mcp__data_warehouse__query_${String(i).padStart(2, '0')}`,
      description: `Warehouse query ${i}`,
      inputSchema: { type: 'object', properties: { sql: { type: 'string' } } },
    });
  }

  const mcp = await openMcp({
    descriptors,
    invoke: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    logger: { warn: msg => warnings.push(msg) },
  });

  try {
    assert.equal(mcp.tools.length, 64);
    assert.equal(mcp.deferredCount, 71 - 62);
    assert.equal(mcp.omitted.length, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Omitted 2 MCP tool/);
    assert.match(warnings[0], /bad_cyclic/);
    assert.match(warnings[0], /bad_primitive/);

    const searchTool = mcp.tools.find(t => t.name === SEARCH_TOOL_NAME);
    const callTool = mcp.tools.find(t => t.name === CALL_TOOL_NAME);
    assert.ok(searchTool && callTool);
    assert.match(searchTool.description, /mcp__data_warehouse \(9\)/);
    assert.match(searchTool.description, /mcp_dsh_tools_dsh_search_tools/);
    assert.match(searchTool.description, /mcp_dsh_tools_dsh_call_tool/);
    assert.match(callTool.description, /mcp_dsh_tools_dsh_search_tools/);
    assert.match(callTool.description, /mcp_dsh_tools_dsh_call_tool/);
  } finally {
    await mcp.close();
  }
});

test('dsh_search_tools supports offset, includeSchemas, token splitting, 64 KiB cap, and direct fallback', async () => {
  const descriptors = [
    { name: 'read', description: 'Read local project file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'write', description: 'Write local project file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
  ];
  // 20 deferred tools with large ~16 KiB schemas to exercise the 64 KiB cap
  const bigPropDesc = 'D'.repeat(2000);
  for (let i = 0; i < 20; i++) {
    const props = {};
    for (let p = 0; p < 8; p++) {
      props[`field_${p}`] = { type: 'string', description: `${bigPropDesc}_${i}_${p}` };
    }
    descriptors.push({
      name: `mcp__erp_suite__payroll_sync_v${String(i).padStart(2, '0')}`,
      description: `Sync payroll batch ${i}`,
      inputSchema: { type: 'object', properties: props },
    });
  }

  const mcp = await openMcp({
    descriptors,
    maxDirectTools: 4, // 2 direct (read, write) + 2 meta-tools; all 20 mcp__erp_suite__* deferred
    invoke: async (name, args) => ({ content: [{ type: 'text', text: `${name}:${JSON.stringify(args)}` }] }),
  });

  try {
    assert.equal(mcp.tools.length, 4);
    assert.equal(mcp.deferredCount, 20);

    // 1. Token splitting on _ and - and .
    const splitRes = await postMcp(mcp, {
      op: 'call',
      name: SEARCH_TOOL_NAME,
      args: { query: 'erp-suite.payroll_v05', includeSchemas: false },
    });
    const splitData = JSON.parse(splitRes.content[0].text);
    assert.equal(splitData.tools[0].name, 'mcp__erp_suite__payroll_sync_v05');
    assert.equal(splitData.tools[0].inputSchema, undefined);

    // 2. Pagination with offset + limit + includeSchemas: false
    const page1 = JSON.parse((await postMcp(mcp, {
      op: 'call',
      name: SEARCH_TOOL_NAME,
      args: { query: '', limit: 5, offset: 0, includeSchemas: false },
    })).content[0].text);
    const page2 = JSON.parse((await postMcp(mcp, {
      op: 'call',
      name: SEARCH_TOOL_NAME,
      args: { query: '', limit: 5, offset: 5, includeSchemas: false },
    })).content[0].text);
    assert.equal(page1.returned, 5);
    assert.equal(page2.returned, 5);
    assert.equal(page2.offset, 5);
    assert.notEqual(page1.tools[0].name, page2.tools[0].name);

    // 3. 64 KiB response cap with includeSchemas: true
    const cappedRes = await postMcp(mcp, {
      op: 'call',
      name: SEARCH_TOOL_NAME,
      args: { query: 'payroll', limit: 40, includeSchemas: true },
    });
    const cappedText = cappedRes.content[0].text;
    assert.ok(Buffer.byteLength(cappedText, 'utf8') <= MAX_SEARCH_RESPONSE_BYTES, `expected <= ${MAX_SEARCH_RESPONSE_BYTES} bytes, got ${Buffer.byteLength(cappedText, 'utf8')}`);
    const cappedData = JSON.parse(cappedText);
    assert.equal(cappedData.truncated, true);
    assert.ok(cappedData.returned >= 1 && cappedData.returned < 20);
    assert.equal(cappedData.nextOffset, cappedData.returned);

    // 4. Direct tool fallback when deferred has 0 matches for non-empty query
    const directRes = await postMcp(mcp, {
      op: 'call',
      name: SEARCH_TOOL_NAME,
      args: { query: 'read' },
    });
    const directData = JSON.parse(directRes.content[0].text);
    assert.equal(directData.direct, true);
    assert.match(directData.note, /directly-exposed/i);
    assert.equal(directData.tools.length, 1);
    assert.equal(directData.tools[0].name, 'read');
    assert.equal(directData.tools[0].direct, true);
  } finally {
    await mcp.close();
  }
});

test('dsh_call_tool strips mcp_dsh_tools_ prefix, allows direct and deferred dispatch, and blocks meta-tools', async () => {
  const invoked = [];
  const descriptors = [
    { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: { p: { type: 'string' } } } },
    { name: 'write', description: 'Write file', inputSchema: { type: 'object', properties: { p: { type: 'string' } } } },
    { name: 'mcp__alpha_srv__fetch', description: 'Fetch item', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
    { name: 'mcp__alpha_srv__save', description: 'Save item', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
    { name: 'mcp__alpha_srv__delete', description: 'Delete item', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
  ];

  const mcp = await openMcp({
    descriptors,
    maxDirectTools: 4, // direct: read, write + meta-tools; deferred: mcp__alpha_srv__*
    invoke: async (name, args) => {
      invoked.push({ name, args });
      return { content: [{ type: 'text', text: `OK:${name}:${JSON.stringify(args)}` }] };
    },
  });

  try {
    // Call deferred with bare name
    const r1 = await postMcp(mcp, {
      op: 'call',
      name: CALL_TOOL_NAME,
      args: { name: 'mcp__alpha_srv__fetch', arguments: { id: '1' } },
    });
    assert.equal(r1.content[0].text, 'OK:mcp__alpha_srv__fetch:{"id":"1"}');

    // Call deferred with mcp_dsh_tools_ prefix
    const r2 = await postMcp(mcp, {
      op: 'call',
      name: CALL_TOOL_NAME,
      args: { name: 'mcp_dsh_tools_mcp__alpha_srv__save', arguments: { id: '2' } },
    });
    assert.equal(r2.content[0].text, 'OK:mcp__alpha_srv__save:{"id":"2"}');

    // Call direct tool via dsh_call_tool (bare and prefixed)
    const r3 = await postMcp(mcp, {
      op: 'call',
      name: CALL_TOOL_NAME,
      args: { name: 'read', arguments: { p: 'a.txt' } },
    });
    assert.equal(r3.content[0].text, 'OK:read:{"p":"a.txt"}');

    const r4 = await postMcp(mcp, {
      op: 'call',
      name: CALL_TOOL_NAME,
      args: { name: 'mcp_dsh_tools_write', arguments: { p: 'b.txt' } },
    });
    assert.equal(r4.content[0].text, 'OK:write:{"p":"b.txt"}');

    // Meta-tools must NOT be callable via dsh_call_tool
    for (const bad of [SEARCH_TOOL_NAME, CALL_TOOL_NAME, `mcp_dsh_tools_${SEARCH_TOOL_NAME}`, `mcp_dsh_tools_${CALL_TOOL_NAME}`, 'unknown_tool']) {
      const errRes = await postMcp(mcp, {
        op: 'call',
        name: CALL_TOOL_NAME,
        args: { name: bad, arguments: {} },
      });
      assert.equal(errRes.isError, true, `expected isError for ${bad}`);
    }

    assert.deepEqual(invoked, [
      { name: 'mcp__alpha_srv__fetch', args: { id: '1' } },
      { name: 'mcp__alpha_srv__save', args: { id: '2' } },
      { name: 'read', args: { p: 'a.txt' } },
      { name: 'write', args: { p: 'b.txt' } },
    ]);
  } finally {
    await mcp.close();
  }
});

test('mcp-stdio.cjs survives oversized (>4 MiB) JSON-RPC lines, replies -32600, and keeps serving subsequent frames', async () => {
  const mcp = await openMcp({
    descriptors: [
      { name: 'echo', description: 'Echo input', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } },
    ],
    invoke: async (_name, args) => ({ content: [{ type: 'text', text: `ECHO:${args.msg}` }] }),
  });

  const env = { ...process.env };
  for (const item of mcp.declaration.env) env[item.name] = item.value;
  const child = spawn(mcp.declaration.command, mcp.declaration.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });

  const responses = [];
  let lineBuf = '';
  const waiters = [];
  const pushResponse = msg => {
    responses.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(msg)) {
        const w = waiters.splice(i, 1)[0];
        w.resolve(msg);
      }
    }
  };
  const waitFor = (pred, timeoutMs = 5000) => {
    const existing = responses.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for stdio JSON-RPC response')), timeoutMs);
      waiters.push({
        pred,
        resolve: msg => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
    });
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    lineBuf += chunk;
    let idx;
    while ((idx = lineBuf.indexOf('\n')) !== -1) {
      const line = lineBuf.slice(0, idx).trim();
      lineBuf = lineBuf.slice(idx + 1);
      if (line) pushResponse(JSON.parse(line));
    }
  });

  try {
    // 1. Initialize bridge
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
    const initRes = await waitFor(m => m.id === 1);
    assert.ok(initRes.result?.capabilities?.tools);

    // 2. Send oversized (> 4 MiB) JSON-RPC request with numeric id
    const hugeBlob = 'x'.repeat(4 * 1024 * 1024 + 8192);
    child.stdin.write(`{"jsonrpc":"2.0","id":77,"method":"tools/call","params":{"name":"echo","arguments":{"msg":"${hugeBlob}"}}}\n`);
    const errRes = await waitFor(m => m.id === 77);
    assert.equal(errRes.error?.code, -32600);
    assert.match(errRes.error?.message, /maximum size/i);

    // 2b. Send chunked oversized JSON-RPC request with string id
    child.stdin.write('{"jsonrpc":"2.0","id":"big-str-1","method":"tools/call","params":{"msg":"');
    const chunk = 'y'.repeat(256 * 1024);
    for (let i = 0; i < 18; i++) child.stdin.write(chunk);
    child.stdin.write('"}}\n');
    const errStrRes = await waitFor(m => m.id === 'big-str-1');
    assert.equal(errStrRes.error?.code, -32600);
    assert.match(errStrRes.error?.message, /maximum size/i);

    // 3. Send oversized notification (no top-level id, only nested params.id) -> must not emit bogus id response
    child.stdin.write(`{"jsonrpc":"2.0","method":"notifications/oversized","params":{"id":999,"blob":"${hugeBlob}"}}\n`);

    // 4. Subsequent ping and tools/call MUST succeed cleanly (process stayed alive!)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
    const pingRes = await waitFor(m => m.id === 2);
    assert.deepEqual(pingRes.result, {});

    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'echo', arguments: { msg: 'still-alive' } },
    }) + '\n');
    const callRes = await waitFor(m => m.id === 3);
    assert.equal(callRes.result?.content?.[0]?.text, 'ECHO:still-alive');
    assert.equal(responses.some(m => m.id === 999), false);
    assert.equal(child.exitCode, null);
  } finally {
    child.stdin.end();
    await new Promise(resolve => child.once('close', resolve));
    await mcp.close();
  }
});
