'use strict';

const fs = require('node:fs');
const http = require('node:http');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { basename, join } = require('node:path');
const { projectToolSchema } = require('./schema.cjs');

const HOST = '127.0.0.1';
const TOKEN_ENV = 'DSH_ACP_MCP_TOKEN';
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_TOOLS = 512;
const CORE_TOOL_PRIORITY = new Set([
  'read', 'write', 'edit', 'str_replace_editor', 'glob', 'grep', 'pwsh', 'bash',
  'read_image', 'working_directory', 'skill', 'todo_write', 'ask_user_question',
  'present', 'job_list', 'job_output', 'job_kill', 'antigravity_status',
]);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function resolveNodeExecutable() {
  const override = process.env.DSH_NODE_EXECUTABLE;
  if (override) {
    try {
      if (fs.statSync(override).isFile()) return { command: override, needsElectronRunAsNode: false };
    } catch {}
  }
  const base = basename(process.execPath).toLowerCase();
  if (/^node(?:js)?(?:\.exe)?$/.test(base)) {
    return { command: process.execPath, needsElectronRunAsNode: false };
  }
  return { command: process.execPath, needsElectronRunAsNode: true };
}

// Each ACP call/binding gets a private listener, credential and immutable catalog snapshot.
// Authorization and schema validation for execution remain in the supplied DSH invoke.
async function openMcp({ descriptors, invoke, signal }) {
  signal?.throwIfAborted();
  if (!Array.isArray(descriptors) || typeof invoke !== 'function') throw new TypeError('Invalid MCP configuration');
  const names = new Set();
  const tools = [];
  const omitted = [];
  const ordered = [
    ...descriptors.filter(d => CORE_TOOL_PRIORITY.has(d?.name)),
    ...descriptors.filter(d => !CORE_TOOL_PRIORITY.has(d?.name)),
  ];
  for (const descriptor of ordered) {
    const { name, title, description, inputSchema, outputSchema, annotations } = descriptor ?? {};
    if (typeof name !== 'string' || !name || names.has(name)) {
      omitted.push({ name: String(name ?? ''), reason: 'duplicate or invalid name' });
      continue;
    }
    if (tools.length >= MAX_TOOLS) {
      omitted.push({ name, reason: `tool limit ${MAX_TOOLS} reached` });
      continue;
    }
    const projected = projectToolSchema(inputSchema);
    if ('reason' in projected) {
      omitted.push({ name, reason: `schema omitted (${projected.reason})` });
      continue;
    }
    names.add(name);
    tools.push({ name, title, description, inputSchema: projected.schema, outputSchema, annotations });
  }
  const catalog = JSON.stringify({ tools });
  const token = randomBytes(32);
  const lifetime = new AbortController();
  let port;

  const serve = async (req, res) => {
    const reply = (status, body = '{}') => {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(body);
      }
    };
    if (req.method !== 'POST' || req.url !== '/mcp' || req.headers.origin !== undefined || req.headers.host !== `${HOST}:${port}`) {
      return reply(404);
    }
    const supplied = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
    if (!supplied || !timingSafeEqual(token, Buffer.from(supplied, 'hex'))) return reply(401);
    if (req.headers['content-type'] !== 'application/json') return reply(415);

    const disconnect = new AbortController();
    res.once('close', () => disconnect.abort());
    const callSignal = AbortSignal.any([lifetime.signal, disconnect.signal]);
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > MAX_REQUEST_BYTES) return reply(413);
        chunks.push(chunk);
      }
      let frame;
      try { frame = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return reply(400); }
      if (!object(frame)) return reply(400);
      callSignal.throwIfAborted();
      const { op, name, args } = frame;
      const keys = Object.keys(frame).length;
      if (op === 'list' && keys === 1) return reply(200, catalog);
      if (op !== 'call' || keys !== 3 || !object(args)) return reply(400);
      if (!names.has(name)) return reply(403);
      const result = await invoke(name, args, callSignal);
      callSignal.throwIfAborted();
      if (!object(result) || !Array.isArray(result.content)) return reply(503);
      return reply(200, JSON.stringify(result));
    } catch {
      if (!callSignal.aborted) reply(503);
    }
  };

  const server = http.createServer({ requestTimeout: 0, headersTimeout: 10000, maxHeaderSize: 8192 }, (req, res) => {
    serve(req, res).catch(() => res.destroy());
  });
  server.timeout = 0;
  await new Promise((resolve, reject) => {
    const failed = error => reject(error);
    server.once('error', failed);
    server.listen(0, HOST, () => {
      server.off('error', failed);
      resolve();
    });
  });
  port = server.address().port;

  let closing;
  function close() {
    if (closing) return closing;
    signal?.removeEventListener('abort', close);
    closing = new Promise(resolve => server.close(() => resolve()));
    lifetime.abort();
    server.closeAllConnections();
    return closing;
  }
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) {
    await close();
    signal.throwIfAborted();
  }

  const nodeExec = resolveNodeExecutable();
  const env = [{ name: TOKEN_ENV, value: token.toString('hex') }];
  if (nodeExec.needsElectronRunAsNode) {
    env.push({ name: 'ELECTRON_RUN_AS_NODE', value: '1' });
  }

  return {
    tools,
    omitted,
    declaration: {
      name: 'dsh_tools',
      command: nodeExec.command,
      args: [join(__dirname, 'mcp-stdio.cjs'), String(port)],
      env,
    },
    close,
  };
}

module.exports = { openMcp };
