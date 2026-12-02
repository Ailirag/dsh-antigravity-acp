'use strict';

const { randomUUID } = require('node:crypto');

const DEFAULT_BATCH_MS = 80;
const MAX_BATCH = 16;
const MAX_STAGED = 16;
const MAX_ARG_BYTES = 512 * 1024;
const MAX_RESULT_BYTES = 256 * 1024;
const MIN_DATA_URI_BASE64_LEN = 256;
const MIN_RAW_BASE64_LEN = 2000;

const DATA_URI_BASE64_RE = new RegExp(
  `data:(?:image|audio|video|application\\/(?:octet-stream|pdf))[^;,\\s]{0,64};base64,[A-Za-z0-9+/=\\r\\n]{${MIN_DATA_URI_BASE64_LEN},}`,
  'gi'
);
const RAW_BASE64_RE = new RegExp(
  `(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/]{${MIN_RAW_BASE64_LEN},}={0,2}(?![A-Za-z0-9+/_-])`,
  'g'
);

const unavailable = () => ({ isError: true, content: [{ type: 'text', text: 'Tool unavailable in this DSH step' }] });

function sanitizeToolText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(DATA_URI_BASE64_RE, m => `[binary data URI withheld (${m.length} chars) — pass a file path or native image instead]`)
    .replace(RAW_BASE64_RE, m => `[large base64 payload withheld (${m.length} chars)]`);
}

function truncateUtf8(text, maxBytes) {
  const total = Buffer.byteLength(text, 'utf8');
  if (total <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  let end = Math.max(0, maxBytes);
  // Step back over UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte code point.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  const head = buf.subarray(0, end).toString('utf8');
  return `${head}\n...[truncated ${total - end} bytes]`;
}

function formatResultContent(blocks) {
  const raw = Array.isArray(blocks) ? blocks : [];
  const items = [];
  for (const x of raw) {
    if (!x || typeof x !== 'object') continue;
    if (x.type === 'text' && typeof x.text === 'string') {
      const clean = sanitizeToolText(x.text);
      if (clean.length > 0) items.push({ type: 'text', text: clean });
    } else if (x.type === 'image') {
      const name = x.attachment?.name || x.attachment?.attachmentId || x.attachment?.id || 'image';
      items.push({ type: 'text', text: `[image: ${name}]` });
    } else if (x.type === 'file') {
      const name = x.attachment?.name || x.attachment?.attachmentId || x.attachment?.id || 'file';
      items.push({ type: 'text', text: `[file: ${name}]` });
    } else {
      items.push({ type: 'text', text: `[${String(x.type || 'content')}]` });
    }
  }
  if (items.length === 0) {
    return [{ type: 'text', text: '(empty output)' }];
  }
  let remaining = MAX_RESULT_BYTES;
  const out = [];
  for (const item of items) {
    if (remaining <= 0) break;
    const bytes = Buffer.byteLength(item.text, 'utf8');
    if (bytes <= remaining) {
      out.push(item);
      remaining -= bytes;
    } else {
      out.push({ type: 'text', text: truncateUtf8(item.text, remaining) });
      remaining = 0;
    }
  }
  return out;
}

// Suspends MCP tool calls across DSH AgentLoop boundaries.
// Supports parallel call batching (up to MAX_BATCH) and staged overflow calls (up to MAX_STAGED).
function createToolGap({ signal, advertised, emit, emitBatch, batchMs = DEFAULT_BATCH_MS }) {
  const allowed = new Set(advertised);
  const dispatchBatch = emitBatch ?? (calls => { for (const c of calls) emit(c); });

  const collecting = new Map();
  const activeBatch = new Map();
  const staged = [];
  let batchTimer;
  let closed = false;

  function clearTimer() {
    if (batchTimer) {
      clearTimeout(batchTimer);
      batchTimer = undefined;
    }
  }

  function flushCollecting() {
    clearTimer();
    if (closed || collecting.size === 0 || activeBatch.size > 0) return;
    const batch = [];
    for (const entry of collecting.values()) {
      activeBatch.set(entry.id, entry);
      batch.push(entry.call);
    }
    collecting.clear();
    try {
      dispatchBatch(batch);
    } catch {
      for (const entry of activeBatch.values()) entry.finish(unavailable());
      activeBatch.clear();
    }
  }

  function flushStaged() {
    if (closed || activeBatch.size > 0 || staged.length === 0) return false;
    const count = Math.min(MAX_BATCH, staged.length);
    const batch = [];
    for (let i = 0; i < count; i++) {
      const entry = staged.shift();
      activeBatch.set(entry.id, entry);
      batch.push(entry.call);
    }
    try {
      dispatchBatch(batch);
      return true;
    } catch {
      for (const entry of activeBatch.values()) entry.finish(unavailable());
      activeBatch.clear();
      return false;
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimer();
    signal.removeEventListener('abort', close);
    for (const entry of collecting.values()) entry.finish(unavailable());
    collecting.clear();
    for (const entry of activeBatch.values()) entry.finish(unavailable());
    activeBatch.clear();
    while (staged.length > 0) staged.shift().finish(unavailable());
  }

  signal.addEventListener('abort', close, { once: true });
  if (signal.aborted) close();

  function invoke(name, args, requestSignal) {
    if (
      closed ||
      !allowed.has(name) ||
      requestSignal?.aborted ||
      !args ||
      typeof args !== 'object' ||
      Array.isArray(args)
    ) {
      return Promise.resolve(unavailable());
    }
    let json;
    try { json = JSON.stringify(args); } catch { return Promise.resolve(unavailable()); }
    if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > MAX_ARG_BYTES) {
      return Promise.resolve(unavailable());
    }
    if (activeBatch.size > 0 && staged.length >= MAX_STAGED) {
      return Promise.resolve(unavailable());
    }
    if (activeBatch.size === 0 && collecting.size >= MAX_BATCH && staged.length >= MAX_STAGED) {
      return Promise.resolve(unavailable());
    }

    const id = `call_${randomUUID().replaceAll('-', '')}`;
    const call = { type: 'tool-call', id, name, arguments: json };

    return new Promise(resolve => {
      let settled = false;
      const onAbort = () => finish(unavailable());
      const finish = value => {
        if (settled) return;
        settled = true;
        requestSignal?.removeEventListener('abort', onAbort);
        collecting.delete(id);
        activeBatch.delete(id);
        const idx = staged.findIndex(e => e.id === id);
        if (idx >= 0) staged.splice(idx, 1);
        resolve(value);
      };

      const entry = { id, name, call, finish };
      requestSignal?.addEventListener('abort', onAbort, { once: true });

      if (activeBatch.size > 0 || collecting.size >= MAX_BATCH) {
        staged.push(entry);
        return;
      }

      collecting.set(id, entry);
      if (collecting.size >= MAX_BATCH) {
        flushCollecting();
      } else if (!batchTimer) {
        batchTimer = setTimeout(flushCollecting, batchMs);
        batchTimer.unref?.();
      }
    });
  }

  function deliver(messages) {
    if (closed || activeBatch.size === 0 || !Array.isArray(messages)) return false;
    const matched = new Map();
    for (const id of activeBatch.keys()) {
      let found;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m?.role !== 'tool' || m.toolCallId !== id) continue;
        if (found || m.source?.kind !== 'tool' || m.source.callId !== id) return false;
        found = m;
      }
      if (!found) return false;
      matched.set(id, found);
    }
    const entries = [...activeBatch.values()];
    activeBatch.clear();
    for (const entry of entries) {
      const m = matched.get(entry.id);
      const content = formatResultContent(m.content);
      entry.finish({ content, ...(m.isError ? { isError: true } : {}) });
    }
    return true;
  }

  return {
    invoke,
    deliver,
    flushStaged,
    close,
    hasActive: () => activeBatch.size > 0,
    activeIds: () => new Set(activeBatch.keys()),
    get pendingId() { return activeBatch.keys().next().value; },
    get pendingCount() { return collecting.size + activeBatch.size + staged.length; },
  };
}

module.exports = {
  createToolGap,
  sanitizeToolText,
  formatResultContent,
  MAX_ARG_BYTES,
  MAX_RESULT_BYTES,
  MAX_BATCH,
  MAX_STAGED,
};
