'use strict';

const http = require('node:http');

const port = Number(process.argv[2]);
const token = process.env.DSH_ACP_MCP_TOKEN;
if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{64}$/.test(token ?? '')) process.exit(2);

const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const denied = { content: [{ type: 'text', text: 'Tool unavailable or denied by the DSH session policy.' }], isError: true };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const MAX_LINE = 4 * 1024 * 1024;
const ID_PREFIX_LIMIT = 4096;

function extractJsonRpcId(prefix) {
  if (typeof prefix !== 'string' || !prefix) return undefined;
  const trimmed = prefix.trimStart();
  if (!trimmed.startsWith('{')) return undefined;
  // Restrict extraction to the region before "params" so nested params.id is never confused with request id.
  const paramsIdx = trimmed.indexOf('"params"');
  const searchArea = paramsIdx >= 0 ? trimmed.slice(0, paramsIdx) : trimmed;
  const m = /(?:^|[{,])\s*"id"\s*:\s*(?:(-?\d+)(?=\s*[,}])|"((?:[^"\\]|\\.)*)"(?=\s*[,}]))/.exec(searchArea);
  if (!m) return undefined;
  if (m[1] !== undefined) {
    const num = Number(m[1]);
    return Number.isSafeInteger(num) ? num : undefined;
  }
  try {
    const str = JSON.parse(`"${m[2]}"`);
    return typeof str === 'string' ? str : undefined;
  } catch {
    return undefined;
  }
}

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

function handleOversizedLine(prefix) {
  if (stopped) return;
  const id = extractJsonRpcId(prefix);
  if (id === undefined || active.has(id)) return;
  const out = {
    jsonrpc: '2.0',
    id,
    error: { code: -32600, message: 'Request frame exceeds maximum size' },
  };
  process.stdout.write(JSON.stringify(out) + '\n');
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
  let discarding = false;
  let discardPrefix = '';
  for await (const chunk of process.stdin) {
    let data = chunk;
    if (discarding) {
      const nl = data.indexOf('\n');
      if (nl === -1) {
        if (discardPrefix.length < ID_PREFIX_LIMIT) {
          discardPrefix += data.slice(0, ID_PREFIX_LIMIT - discardPrefix.length);
        }
        continue;
      }
      if (discardPrefix.length < ID_PREFIX_LIMIT) {
        discardPrefix += data.slice(0, Math.min(nl, ID_PREFIX_LIMIT - discardPrefix.length));
      }
      handleOversizedLine(discardPrefix);
      discarding = false;
      discardPrefix = '';
      data = data.slice(nl + 1);
      if (!data) continue;
    }

    const nlInData = data.indexOf('\n');
    if (nlInData === -1) {
      if (buffer.length + data.length > MAX_LINE) {
        discarding = true;
        const need = Math.max(0, ID_PREFIX_LIMIT - buffer.length);
        discardPrefix = (need > 0 ? buffer + data.slice(0, need) : buffer).slice(0, ID_PREFIX_LIMIT);
        buffer = '';
      } else {
        buffer += data;
      }
      continue;
    }

    buffer += data;
    let i;
    while ((i = buffer.indexOf('\n')) !== -1) {
      if (i > MAX_LINE) {
        handleOversizedLine(buffer.slice(0, ID_PREFIX_LIMIT));
        buffer = buffer.slice(i + 1);
        continue;
      }
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      void receive(line);
    }
    if (buffer.length > MAX_LINE) {
      discarding = true;
      discardPrefix = buffer.slice(0, ID_PREFIX_LIMIT);
      buffer = '';
    }
  }
  if (discarding) {
    handleOversizedLine(discardPrefix);
  }
})().catch(() => { process.exitCode = 1; }).finally(stop);
