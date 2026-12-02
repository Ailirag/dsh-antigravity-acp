'use strict';

const http = require('node:http');

const port = Number(process.argv[2]);
const token = process.env.DSH_ACP_MCP_TOKEN;
if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{64}$/.test(token ?? '')) process.exit(2);

const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const denied = { content: [{ type: 'text', text: 'Tool unavailable or denied by the DSH session policy.' }], isError: true };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const MAX_LINE = 4 * 1024 * 1024;

function request(frame, signal) {
  const body = JSON.stringify(frame);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false, signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, async res => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('Unavailable'));
        return;
      }
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) { reject(error); }
    });
    req.setTimeout(0);
    req.on('error', reject);
    req.end(body);
  });
}

let initialized = false;
let stopped = false;
const active = new Map();
function stop() {
  if (stopped) return;
  stopped = true;
  for (const controller of active.values()) controller.abort();
  active.clear();
}

async function receive(line) {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!object(message) || message.jsonrpc !== '2.0') return;
  const { id, method, params } = message;
  if (id === undefined) {
    if (method === 'notifications/cancelled') active.get(params?.requestId)?.abort();
    return;
  }
  if ((typeof id !== 'string' && !Number.isSafeInteger(id)) || active.has(id)) return;
  const out = { jsonrpc: '2.0', id };
  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    if (typeof requested !== 'string') out.error = { code: -32602, message: 'Invalid protocol version' };
    else {
      initialized = true;
      out.result = {
        protocolVersion: versions.has(requested) ? requested : '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-acp-tools', version: '0.2.0' },
      };
    }
  } else if (method === 'ping') out.result = {};
  else if (initialized && (method === 'tools/list' || method === 'tools/call')) {
    const controller = new AbortController();
    active.set(id, controller);
    try {
      if (method === 'tools/list') out.result = await request({ op: 'list' }, controller.signal);
      else {
        const args = params?.arguments === undefined ? {} : params.arguments;
        if (typeof params?.name !== 'string' || !object(args)) out.result = denied;
        else out.result = await request({ op: 'call', name: params.name, args }, controller.signal);
      }
    } catch {
      if (method === 'tools/call') out.result = denied;
      else out.error = { code: -32000, message: 'Unavailable' };
    } finally { active.delete(id); }
    if (controller.signal.aborted) return;
  } else out.error = { code: -32601, message: 'Unavailable' };
  if (!stopped) process.stdout.write(JSON.stringify(out) + '\n');
}

process.stdout.on('error', () => { stop(); process.stdin.destroy(); });
process.stdin.on('close', stop);
process.stdin.setEncoding('utf8');
(async () => {
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) !== -1) {
      if (i > MAX_LINE) return;
      void receive(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
    }
    if (buffer.length > MAX_LINE) return;
  }
})().catch(() => { process.exitCode = 1; }).finally(stop);
