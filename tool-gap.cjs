'use strict';

const { randomUUID } = require('node:crypto');

const DEFAULT_BATCH_MS = 80;
const MAX_BATCH = 16;
const MAX_STAGED = 16;
const MAX_ARG_BYTES = 512 * 1024;
const MAX_RESULT_BYTES = 256 * 1024;
const MAX_RESULT_IMAGES = 2;
const MAX_RESULT_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_IMAGE_LONG_EDGE = 1600;
const MIN_DATA_URI_BASE64_LEN = 256;
const MIN_RAW_BASE64_LEN = 2000;

const DATA_URI_BASE64_RE = new RegExp(
  `data:(?:image|audio|video|font|application\\/(?:octet-stream|pdf|zip))[^,\\s]{0,96};base64,[A-Za-z0-9+/=\\r\\n]{${MIN_DATA_URI_BASE64_LEN},}`,
  'gi'
);
const RAW_BASE64_RE = new RegExp(
  `(?<![A-Za-z0-9+/_-])(?:(?:[A-Za-z0-9+/]{60,80}\\r?\\n){24,}[A-Za-z0-9+/]{1,80}={0,2}|[A-Za-z0-9+/]{${MIN_RAW_BASE64_LEN},}={0,2}|[A-Za-z0-9_-]{${MIN_RAW_BASE64_LEN},}={0,2})(?![A-Za-z0-9+/_-])`,
  'g'
);

const unavailable = () => ({ isError: true, content: [{ type: 'text', text: 'Tool unavailable in this DSH step' }] });

function isLikelyBase64(match, offset, source) {
  const compact = match.replace(/[\r\n]/g, '');
  if (compact.length < MIN_RAW_BASE64_LEN) return false;
  const body = compact.replace(/={1,2}$/, '');
  if (!body) return false;

  // Reject pure hex dumps (e.g. long hex buffers or concatenated digests).
  if (/^[0-9a-fA-F]+$/.test(body)) return false;

  let hasUpper = false;
  let hasLower = false;
  let hasDigitOrSym = false;
  let slashCount = 0;
  let plusCount = 0;
  let dashOrUnderCount = 0;
  const distinct = new Set();

  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i);
    if (distinct.size < 16) distinct.add(ch);
    if (ch >= 65 && ch <= 90) hasUpper = true;
    else if (ch >= 97 && ch <= 122) hasLower = true;
    else if (ch >= 48 && ch <= 57) hasDigitOrSym = true;
    else if (ch === 43) { hasDigitOrSym = true; plusCount++; }
    else if (ch === 47) { hasDigitOrSym = true; slashCount++; }
    else if (ch === 45 || ch === 95) { hasDigitOrSym = true; dashOrUnderCount++; }
  }

  // Require mixed character classes (uppercase + lowercase + digits/symbols) and alphabet diversity.
  if (!hasUpper || !hasLower || !hasDigitOrSym) return false;
  if (distinct.size < 8) return false;

  // Never mix standard base64 (+/) and base64url (-_) alphabets.
  if ((slashCount > 0 || plusCount > 0) && dashOrUnderCount > 0) return false;

  // Avoid false-positives on filesystem paths and URLs containing '/' without '+'.
  if (slashCount > 0 && plusCount === 0) {
    if (body.startsWith('/') || slashCount >= 8) return false;
    if (typeof source === 'string' && offset > 0) {
      const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
      const before = source.slice(lineStart, offset);
      if (/(?:https?|file|ftp|s3):\/\/[^\s"'<>]*$/.test(before)) return false;
    }
  }

  return true;
}

function sanitizeToolText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(DATA_URI_BASE64_RE, m => `[binary data URI withheld (${m.length} chars) — pass a file path or native image instead]`)
    .replace(RAW_BASE64_RE, (m, offset, source) => (
      isLikelyBase64(m, offset, source)
        ? `[large base64 payload withheld (${m.length} chars)]`
        : m
    ));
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

function defaultImageTarget(ref) {
  const w = Number(ref?.width);
  const h = Number(ref?.height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { width: 1024, height: 1024, maxBytes: MAX_RESULT_IMAGE_BYTES };
  }
  const longEdge = Math.max(w, h);
  if (longEdge <= MAX_RESULT_IMAGE_LONG_EDGE) {
    return { width: Math.round(w), height: Math.round(h), maxBytes: MAX_RESULT_IMAGE_BYTES };
  }
  const scale = MAX_RESULT_IMAGE_LONG_EDGE / longEdge;
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    maxBytes: MAX_RESULT_IMAGE_BYTES,
  };
}

function applyTextBudget(items) {
  if (items.length === 0) {
    return [{ type: 'text', text: '(empty output)' }];
  }
  let remaining = MAX_RESULT_BYTES;
  const out = [];
  for (const item of items) {
    if (item.type === 'image') {
      out.push(item);
      continue;
    }
    if (remaining <= 0) continue;
    const bytes = Buffer.byteLength(item.text, 'utf8');
    if (bytes <= remaining) {
      out.push(item);
      remaining -= bytes;
    } else {
      out.push({ type: 'text', text: truncateUtf8(item.text, remaining) });
      remaining = 0;
    }
  }
  return out.length > 0 ? out : [{ type: 'text', text: '(empty output)' }];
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
  return applyTextBudget(items);
}

function hasEligibleImage(blocks) {
  if (!Array.isArray(blocks)) return false;
  for (const x of blocks) {
    if (x && typeof x === 'object' && x.type === 'image' && !x.offloaded && x.attachment) {
      return true;
    }
  }
  return false;
}

async function formatResultContentAsync(blocks, { attachments, imageTargetFn, signal } = {}) {
  const raw = Array.isArray(blocks) ? blocks : [];
  const canRead = Boolean(
    attachments &&
    (typeof attachments.readImageRequest === 'function' || typeof attachments.readImage === 'function')
  );
  if (!canRead || !hasEligibleImage(raw)) {
    return formatResultContent(raw);
  }

  const items = [];
  let imageCount = 0;
  let totalImageBytes = 0;

  for (const x of raw) {
    if (!x || typeof x !== 'object') continue;
    if (x.type === 'text' && typeof x.text === 'string') {
      const clean = sanitizeToolText(x.text);
      if (clean.length > 0) items.push({ type: 'text', text: clean });
    } else if (x.type === 'image') {
      const name = x.attachment?.name || x.attachment?.attachmentId || x.attachment?.id || 'image';
      let attached = false;
      if (!x.offloaded && x.attachment && imageCount < MAX_RESULT_IMAGES && !signal?.aborted) {
        try {
          let loaded;
          if (typeof attachments.readImageRequest === 'function') {
            const target = typeof imageTargetFn === 'function'
              ? imageTargetFn(x.attachment)
              : defaultImageTarget(x.attachment);
            loaded = await attachments.readImageRequest(x.attachment, target, signal);
          } else if (typeof attachments.readImage === 'function') {
            loaded = await attachments.readImage(x.attachment, signal);
          }
          const bytes = loaded?.data;
          if (
            bytes &&
            typeof bytes.byteLength === 'number' &&
            bytes.byteLength > 0 &&
            totalImageBytes + bytes.byteLength <= MAX_RESULT_IMAGE_BYTES
          ) {
            imageCount++;
            totalImageBytes += bytes.byteLength;
            const mimeType = loaded?.mediaType || loaded?.ref?.mediaType || x.attachment?.mediaType || 'image/png';
            const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
            items.push({ type: 'image', data, mimeType });
            attached = true;
          }
        } catch {
          // Fall back to text placeholder if attachment cannot be loaded.
        }
      }
      if (!attached) {
        items.push({ type: 'text', text: `[image: ${name}]` });
      }
    } else if (x.type === 'file') {
      const name = x.attachment?.name || x.attachment?.attachmentId || x.attachment?.id || 'file';
      items.push({ type: 'text', text: `[file: ${name}]` });
    } else {
      items.push({ type: 'text', text: `[${String(x.type || 'content')}]` });
    }
  }

  return applyTextBudget(items);
}

// Suspends MCP tool calls across DSH AgentLoop boundaries.
// Supports parallel call batching (up to MAX_BATCH) and staged overflow calls (up to MAX_STAGED).
function createToolGap({ signal, advertised, emit, emitBatch, batchMs = DEFAULT_BATCH_MS, attachments, imageTargetFn }) {
  const allowed = new Set(advertised);
  const dispatchBatch = emitBatch ?? (calls => { for (const c of calls) emit(c); });
  const canReadImages = Boolean(
    attachments &&
    (typeof attachments.readImageRequest === 'function' || typeof attachments.readImage === 'function')
  );

  const collecting = new Map();
  const activeBatch = new Map();
  const dispatched = new Set();
  const dispatchedAborted = new Set();
  const recentlyAborted = new Set();
  const inFlightDeliveries = new Set();
  const staged = [];
  let batchTimer;
  let closed = false;

  const hasOutstandingBatch = () => activeBatch.size > 0 || dispatchedAborted.size > 0;

  function clearTimer() {
    if (batchTimer) {
      clearTimeout(batchTimer);
      batchTimer = undefined;
    }
  }

  function flushCollecting() {
    clearTimer();
    if (closed || collecting.size === 0 || hasOutstandingBatch()) return;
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
    if (closed || hasOutstandingBatch() || staged.length === 0) return false;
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

  function markDispatched(ids) {
    if (closed || !ids) return;
    for (const id of ids) {
      if (activeBatch.has(id)) {
        dispatched.add(id);
      } else if (recentlyAborted.has(id) && activeBatch.size === 0) {
        recentlyAborted.delete(id);
        dispatched.add(id);
        dispatchedAborted.add(id);
      }
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimer();
    signal.removeEventListener('abort', close);
    dispatched.clear();
    dispatchedAborted.clear();
    recentlyAborted.clear();
    for (const entry of collecting.values()) entry.finish(unavailable());
    collecting.clear();
    for (const entry of activeBatch.values()) entry.finish(unavailable());
    activeBatch.clear();
    for (const entry of inFlightDeliveries.values()) entry.finish(unavailable());
    inFlightDeliveries.clear();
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
    if (hasOutstandingBatch() && staged.length >= MAX_STAGED) {
      return Promise.resolve(unavailable());
    }
    if (!hasOutstandingBatch() && collecting.size >= MAX_BATCH && staged.length >= MAX_STAGED) {
      return Promise.resolve(unavailable());
    }

    const id = `call_${randomUUID().replaceAll('-', '')}`;
    const call = { type: 'tool-call', id, name, arguments: json };

    return new Promise(resolve => {
      let settled = false;
      let entry;
      const finish = value => {
        if (settled) return;
        settled = true;
        requestSignal?.removeEventListener('abort', onAbort);
        collecting.delete(id);
        activeBatch.delete(id);
        if (entry) inFlightDeliveries.delete(entry);
        const idx = staged.findIndex(e => e.id === id);
        if (idx >= 0) staged.splice(idx, 1);
        resolve(value);
      };
      const onAbort = () => {
        const wasActive = activeBatch.has(id);
        const wasDispatched = dispatched.has(id);
        if (wasDispatched) {
          dispatchedAborted.add(id);
        } else if (wasActive) {
          recentlyAborted.add(id);
        }
        finish(unavailable());
        if (collecting.size === 0) clearTimer();
        // Only auto-flush staged on pre-dispatch aborts; post-dispatch aborts wait for DSH's deliver().
        if (wasActive && !wasDispatched && !closed && !hasOutstandingBatch() && staged.length > 0) {
          flushStaged();
        }
      };

      entry = { id, name, call, finish, requestSignal };
      requestSignal?.addEventListener('abort', onAbort, { once: true });

      if (hasOutstandingBatch() || collecting.size >= MAX_BATCH) {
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
    if (closed || !hasOutstandingBatch() || !Array.isArray(messages)) return false;
    const expectedIds = new Set([...activeBatch.keys(), ...dispatchedAborted]);
    const matched = new Map();
    for (const id of expectedIds) {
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
    dispatched.clear();
    dispatchedAborted.clear();
    recentlyAborted.clear();
    for (const entry of entries) {
      const m = matched.get(entry.id);
      if (canReadImages && hasEligibleImage(m.content)) {
        inFlightDeliveries.add(entry);
        const readSignal = entry.requestSignal
          ? AbortSignal.any([signal, entry.requestSignal])
          : signal;
        formatResultContentAsync(m.content, { attachments, imageTargetFn, signal: readSignal })
          .then(
            content => {
              inFlightDeliveries.delete(entry);
              entry.finish({ content, ...(m.isError ? { isError: true } : {}) });
            },
            () => {
              inFlightDeliveries.delete(entry);
              entry.finish({ content: formatResultContent(m.content), ...(m.isError ? { isError: true } : {}) });
            }
          );
      } else {
        const content = formatResultContent(m.content);
        entry.finish({ content, ...(m.isError ? { isError: true } : {}) });
      }
    }
    return true;
  }

  return {
    invoke,
    deliver,
    flushStaged,
    markDispatched,
    close,
    hasActive: () => hasOutstandingBatch(),
    activeIds: () => new Set([...activeBatch.keys(), ...dispatchedAborted]),
    get pendingId() { return activeBatch.keys().next().value ?? dispatchedAborted.values().next().value; },
    get pendingCount() { return collecting.size + activeBatch.size + staged.length; },
  };
}

module.exports = {
  createToolGap,
  sanitizeToolText,
  formatResultContent,
  formatResultContentAsync,
  MAX_ARG_BYTES,
  MAX_RESULT_BYTES,
  MAX_RESULT_IMAGES,
  MAX_RESULT_IMAGE_BYTES,
  MAX_BATCH,
  MAX_STAGED,
};
