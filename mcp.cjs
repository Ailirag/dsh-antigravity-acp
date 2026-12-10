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
const DEFAULT_MAX_DIRECT_TOOLS = 64;
const MAX_SEARCH_RESPONSE_BYTES = 64 * 1024;
const MCP_TOOL_PREFIX = 'mcp_dsh_tools_';
const SEARCH_TOOL_NAME = 'dsh_search_tools';
const CALL_TOOL_NAME = 'dsh_call_tool';

const CORE_TOOL_PRIORITY = new Set([
  'read', 'write', 'edit', 'str_replace_editor', 'glob', 'grep', 'pwsh', 'bash',
  'read_image', 'working_directory', 'skill', 'todo_write', 'ask_user_question',
  'present', 'job_list', 'job_output', 'job_kill', 'web_fetch', 'web_search',
  'antigravity_status',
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

function tierOf(name) {
  if (CORE_TOOL_PRIORITY.has(name)) return 0;
  if (typeof name === 'string' && !name.startsWith('mcp__')) return 1;
  return 2;
}

function summarizeNamespaces(tools) {
  const counts = new Map();
  for (const t of tools) {
    const m = /^mcp__(.+?)__/.exec(t.name);
    const ns = m ? `mcp__${m[1]}` : t.name.split('_')[0] || 'other';
    counts.set(ns, (counts.get(ns) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([ns, n]) => `${ns} (${n})`)
    .join(', ');
}

function scoreTools(toolList, query, tokens) {
  if (!query) {
    return toolList.map(tool => ({ tool, score: 1 }));
  }
  const effectiveTokens = tokens.length > 0 ? tokens : [query];
  const scored = [];
  for (const tool of toolList) {
    const nameLow = tool.name.toLowerCase();
    const descLow = (tool.description || '').toLowerCase();
    let score = 0;
    if (nameLow === query) score += 100;
    else if (nameLow.includes(query)) score += 40;
    else if (descLow.includes(query)) score += 20;
    let matchedTokens = 0;
    for (const tok of effectiveTokens) {
      if (nameLow.includes(tok)) { score += 10; matchedTokens++; }
      else if (descLow.includes(tok)) { score += 4; matchedTokens++; }
    }
    if (score > 0 && matchedTokens > 0) {
      scored.push({ tool, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
  return scored;
}

function searchDeferredTools(deferredTools, options = {}, directTools = []) {
  const opts = object(options) ? options : {};
  const limit = Math.max(1, Math.min(40, Number.isFinite(Number(opts.limit)) ? Math.floor(Number(opts.limit)) : 15));
  const offset = Math.max(0, Number.isFinite(Number(opts.offset)) ? Math.floor(Number(opts.offset)) : 0);
  const includeSchemas = opts.includeSchemas !== false;
  const rawQuery = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
  const query = rawQuery.startsWith(MCP_TOOL_PREFIX) ? rawQuery.slice(MCP_TOOL_PREFIX.length) : rawQuery;
  const tokens = query ? query.split(/[\s,;/._-]+/).filter(Boolean) : [];

  let scored = scoreTools(deferredTools, query, tokens);
  let fromDirect = false;

  if (scored.length === 0 && query) {
    const searchableDirect = Array.isArray(directTools)
      ? directTools.filter(t => t && t.name !== SEARCH_TOOL_NAME && t.name !== CALL_TOOL_NAME)
      : [];
    const directScored = scoreTools(searchableDirect, query, tokens);
    if (directScored.length > 0) {
      scored = directScored;
      fromDirect = true;
    }
  }

  const page = scored.slice(offset, offset + limit);
  const makeEntry = (tool, withSchema) => ({
    name: tool.name,
    ...(fromDirect ? { direct: true } : {}),
    description: tool.description,
    ...(withSchema ? { inputSchema: tool.inputSchema } : {}),
    ...(includeSchemas && !withSchema ? { schemaOmitted: true } : {}),
  });

  const buildPayload = (toolsList, truncated) => {
    const payload = {
      totalDeferred: deferredTools.length,
      matched: scored.length,
      offset,
      returned: toolsList.length,
    };
    if (truncated) {
      payload.truncated = true;
      payload.nextOffset = offset + toolsList.length;
    }
    if (fromDirect) {
      payload.direct = true;
      payload.note = `No deferred tools matched "${query}". Returning directly-exposed tools (callable directly as ${MCP_TOOL_PREFIX}<name> or via ${MCP_TOOL_PREFIX}${CALL_TOOL_NAME}).`;
    }
    payload.tools = toolsList;
    return JSON.stringify(payload, null, 2);
  };

  const items = [];
  let truncated = false;
  for (const { tool } of page) {
    const candidate = makeEntry(tool, includeSchemas);
    const nextList = [...items, candidate];
    const nextText = buildPayload(nextList, false);
    if (Buffer.byteLength(nextText, 'utf8') <= MAX_SEARCH_RESPONSE_BYTES) {
      items.push(candidate);
      continue;
    }
    if (items.length === 0 && includeSchemas) {
      const compact = makeEntry(tool, false);
      const compactText = buildPayload([compact], page.length > 1);
      if (Buffer.byteLength(compactText, 'utf8') <= MAX_SEARCH_RESPONSE_BYTES) {
        items.push(compact);
        truncated = page.length > 1;
        break;
      }
      const minimal = {
        name: tool.name,
        ...(fromDirect ? { direct: true } : {}),
        description: typeof tool.description === 'string' ? tool.description.slice(0, 512) : '',
        schemaOmitted: true,
      };
      items.push(minimal);
      truncated = page.length > 1;
      break;
    }
    truncated = true;
    break;
  }

  let text = buildPayload(items, truncated);
  while (items.length > 0 && Buffer.byteLength(text, 'utf8') > MAX_SEARCH_RESPONSE_BYTES) {
    items.pop();
    truncated = true;
    text = buildPayload(items, true);
  }

  return {
    content: [{ type: 'text', text }],
  };
}

// Each ACP call/binding gets a private listener, credential and immutable catalog snapshot.
// Authorization and schema validation for execution remain in the supplied DSH invoke.
async function openMcp({ descriptors, invoke, signal, maxDirectTools = DEFAULT_MAX_DIRECT_TOOLS, logger }) {
  signal?.throwIfAborted();
  if (!Array.isArray(descriptors) || typeof invoke !== 'function') throw new TypeError('Invalid MCP configuration');
  const seen = new Set();
  const projectedTools = [];
  const omitted = [];

  const ordered = descriptors
    .map((d, idx) => ({ d, idx, tier: tierOf(d?.name) }))
    .sort((a, b) => a.tier - b.tier || a.idx - b.idx)
    .map(x => x.d);

  for (const descriptor of ordered) {
    const { name, title, description, inputSchema, outputSchema, annotations } = descriptor ?? {};
    if (typeof name !== 'string' || !name || seen.has(name) || name === SEARCH_TOOL_NAME || name === CALL_TOOL_NAME) {
      omitted.push({ name: String(name ?? ''), reason: 'duplicate or invalid name' });
      continue;
    }
    if (projectedTools.length >= MAX_TOOLS) {
      omitted.push({ name, reason: `tool limit ${MAX_TOOLS} reached` });
      continue;
    }
    const projected = projectToolSchema(inputSchema);
    if ('reason' in projected) {
      omitted.push({ name, reason: `schema omitted (${projected.reason})` });
      continue;
    }
    seen.add(name);
    projectedTools.push({ name, title, description, inputSchema: projected.schema, outputSchema, annotations });
  }

  if (omitted.length > 0) {
    const preview = omitted.slice(0, 8).map(o => `${o.name}: ${o.reason}`).join('; ');
    const more = omitted.length > 8 ? ` (+${omitted.length - 8} more)` : '';
    try {
      logger?.warn?.(`[antigravity-acp] Omitted ${omitted.length} MCP tool(s): ${preview}${more}`);
    } catch {}
  }

  const allToolsMap = new Map();
  for (const t of projectedTools) allToolsMap.set(t.name, t);

  const directCap = Number.isInteger(maxDirectTools) && maxDirectTools >= 4 ? maxDirectTools : DEFAULT_MAX_DIRECT_TOOLS;
  let tools;
  let deferredTools = [];

  if (projectedTools.length <= directCap) {
    tools = projectedTools;
  } else {
    const directCount = Math.max(2, directCap - 2);
    tools = projectedTools.slice(0, directCount);
    deferredTools = projectedTools.slice(directCount);

    const nsSummary = summarizeNamespaces(deferredTools);
    tools.push(
      {
        name: SEARCH_TOOL_NAME,
        description: `Search ${deferredTools.length} additional deferred DSH/MCP tools (${nsSummary}). Exposed in ACP as ${MCP_TOOL_PREFIX}${SEARCH_TOOL_NAME}. Supports offset pagination and includeSchemas: false for compact listings. Invoke discovered tools via ${MCP_TOOL_PREFIX}${CALL_TOOL_NAME} (${CALL_TOOL_NAME}).`,
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Keyword or substring to match against tool names and descriptions. Omit or pass empty string to list tools.' },
            limit: { type: 'number', description: 'Maximum number of tools to return (default 15, max 40).' },
            offset: { type: 'number', description: 'Pagination offset into matching results (default 0).' },
            includeSchemas: { type: 'boolean', description: 'Include full JSON inputSchema per tool (default true; pass false for compact listing).' },
          },
          required: [],
        },
      },
      {
        name: CALL_TOOL_NAME,
        description: `Call any deferred or direct DSH/MCP tool discovered via ${MCP_TOOL_PREFIX}${SEARCH_TOOL_NAME} (${SEARCH_TOOL_NAME}). Exposed in ACP as ${MCP_TOOL_PREFIX}${CALL_TOOL_NAME}. Accepts bare tool names or ${MCP_TOOL_PREFIX}<name>. Executes through DSH AgentLoop with full DSH permissions and sandboxing.`,
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: `Exact tool name returned by ${MCP_TOOL_PREFIX}${SEARCH_TOOL_NAME} (optional ${MCP_TOOL_PREFIX} prefix is stripped automatically).` },
            arguments: { type: 'object', description: 'Arguments object matching the target tool inputSchema.' },
          },
          required: ['name'],
        },
      }
    );
  }

  const directNames = new Set(tools.map(t => t.name));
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
      if (!directNames.has(name)) return reply(403);

      let result;
      if (name === SEARCH_TOOL_NAME && deferredTools.length > 0) {
        result = searchDeferredTools(deferredTools, args, tools);
      } else if (name === CALL_TOOL_NAME && deferredTools.length > 0) {
        const rawTarget = typeof args.name === 'string' ? args.name.trim() : '';
        const targetName = rawTarget.startsWith(MCP_TOOL_PREFIX)
          ? rawTarget.slice(MCP_TOOL_PREFIX.length)
          : rawTarget;
        if (
          !targetName ||
          targetName === SEARCH_TOOL_NAME ||
          targetName === CALL_TOOL_NAME ||
          !allToolsMap.has(targetName)
        ) {
          result = {
            isError: true,
            content: [{ type: 'text', text: `Tool "${rawTarget}" not found. Call ${MCP_TOOL_PREFIX}${SEARCH_TOOL_NAME} first to inspect available tool names.` }],
          };
        } else {
          const targetArgs = args.arguments === undefined ? {} : args.arguments;
          if (!object(targetArgs)) {
            result = {
              isError: true,
              content: [{ type: 'text', text: `Invalid "arguments" for "${targetName}": expected a JSON object.` }],
            };
          } else {
            result = await invoke(targetName, targetArgs, callSignal);
          }
        }
      } else {
        result = await invoke(name, args, callSignal);
      }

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
    deferredCount: deferredTools.length,
    deferredNames: deferredTools.map(t => t.name),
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

module.exports = {
  openMcp,
  DEFAULT_MAX_DIRECT_TOOLS,
  MAX_SEARCH_RESPONSE_BYTES,
  SEARCH_TOOL_NAME,
  CALL_TOOL_NAME,
  summarizeNamespaces,
  searchDeferredTools,
};
