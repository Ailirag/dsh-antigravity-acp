'use strict';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { connect } = require('./acp.cjs');
const { openMcp, SEARCH_TOOL_NAME, CALL_TOOL_NAME } = require('./mcp.cjs');
const { projectToolSchema } = require('./schema.cjs');
const { createToolGap } = require('./tool-gap.cjs');
const { createSessionBindings, resolveBindingStorePath } = require('./session-bindings.cjs');
const { createStatusTracker } = require('./quota.cjs');

const verifiedExeStats = new Map();
const inFlightVerifications = new Map();

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function normalizeSha256(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw Error('Configured Antigravity executable SHA-256 pin (config.sha256) must be a 64-character hex string');
  }
  const trimmed = value.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(trimmed)) {
    throw Error('Configured Antigravity executable SHA-256 pin (config.sha256) must be a 64-character hex string');
  }
  return trimmed;
}

function validateExeConfig(config) {
  if (config?.exe === undefined) return;
  if (typeof config.exe !== 'string') {
    throw Error('Configured Antigravity executable path (config.exe) must be a string');
  }
  const candidate = config.exe.trim();
  if (candidate && !path.isAbsolute(candidate)) {
    throw Error('Configured Antigravity executable path (config.exe) must be absolute');
  }
}

function resolveExecutable(config, env = process.env, platform = process.platform) {
  validateExeConfig(config);
  if (typeof config?.exe === 'string' && config.exe.trim()) {
    const candidate = config.exe.trim();
    if (!isRegularFile(candidate)) {
      throw Error(`Configured Antigravity executable not found: ${candidate}`);
    }
    return candidate;
  }

  for (const envKey of ['AGY_ACP_EXE', 'DSH_ACP_EXE']) {
    const val = env[envKey]?.trim();
    if (val && path.isAbsolute(val) && isRegularFile(val)) {
      return val;
    }
  }

  const candidates = [];
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
  } else {
    const home = env.HOME?.trim() || (env === process.env ? os.homedir() : '');
    if (home) candidates.push(path.join(home, '.local', 'bin', 'agy'));
    candidates.push('/usr/local/bin/agy', '/opt/homebrew/bin/agy');
  }
  const binaryName = platform === 'win32' ? 'agy.exe' : 'agy';
  const pathSep = platform === 'win32' ? ';' : ':';
  for (const dir of (env.PATH ?? env.Path ?? '').split(pathSep)) {
    if (dir && path.isAbsolute(dir)) {
      candidates.push(path.join(dir, binaryName));
    }
  }
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate;
  }

  throw Error('Antigravity CLI (agy) not found. Install Google Antigravity CLI and authenticate it, or configure exe / AGY_ACP_EXE.');
}

function statFingerprint(st) {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

async function verify(exe, expectedSha256, signal) {
  const pin = normalizeSha256(expectedSha256);
  signal?.throwIfAborted();
  const real = await fs.promises.realpath(exe);
  signal?.throwIfAborted();
  const st = await fs.promises.stat(real, { bigint: true });
  if (!st.isFile()) throw Error(`Antigravity executable is not a regular file: ${exe}`);
  if (!pin) return;

  const cacheKey = `${real}\0${pin}`;
  const fp = statFingerprint(st);
  if (verifiedExeStats.get(cacheKey) === fp) return;

  const inflightKey = `${cacheKey}\0${fp}`;
  let entry = inFlightVerifications.get(inflightKey);
  if (!entry) {
    const ac = new AbortController();
    const promise = (async () => {
      const hash = createHash('sha256');
      for await (const bytes of fs.createReadStream(real, { signal: ac.signal })) hash.update(bytes);
      if (hash.digest('hex') !== pin) {
        verifiedExeStats.delete(cacheKey);
        throw Error('Antigravity executable SHA-256 does not match configured pin');
      }
      const stAfter = await fs.promises.stat(real, { bigint: true });
      if (statFingerprint(stAfter) !== fp) {
        verifiedExeStats.delete(cacheKey);
        throw Error('Antigravity executable changed during verification');
      }
      verifiedExeStats.set(cacheKey, fp);
    })();
    entry = { promise, ac, waiters: 0 };
    inFlightVerifications.set(inflightKey, entry);
    promise.finally(() => {
      if (inFlightVerifications.get(inflightKey) === entry) {
        inFlightVerifications.delete(inflightKey);
      }
    }).catch(() => {});
  }

  entry.waiters += 1;
  if (!signal) {
    try {
      return await entry.promise;
    } finally {
      entry.waiters -= 1;
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (aborted, fn) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      entry.waiters -= 1;
      if (aborted && entry.waiters <= 0) entry.ac.abort();
      fn();
    };
    const onAbort = () => {
      const err = signal.reason instanceof Error
        ? signal.reason
        : Object.assign(Error('Antigravity ACP cancelled'), { kind: 'aborted' });
      finish(true, () => reject(err));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      val => finish(false, () => resolve(val)),
      err => finish(false, () => reject(err))
    );
  });
}

const PROVIDER = 'antigravity-acp';
const nativeModels = [
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', contextWindow: 1048576, levels: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', contextWindow: 1048576, levels: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', contextWindow: 1048576, levels: ['low', 'medium', 'high'] },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', contextWindow: 1000000, levels: ['low', 'medium', 'high'] },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', contextWindow: 1000000, levels: ['low', 'medium', 'high'] },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', contextWindow: 1048576, levels: null },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', contextWindow: 1048576, levels: null },
  { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)', contextWindow: 1048576, levels: null },
];
const allModels = nativeModels.flatMap(m => (m.levels ? m.levels.map(level => `${m.id}-${level}`) : [m.id]));
const models = ['gemini-4-neon-high', ...allModels.filter(id => id !== 'gemini-4-neon-high')];

const MAX_BYTES = 1048576;
const MAX_RECONSTRUCTION_CHARS = 96000;
const WARM_IDLE_MS = 10 * 60 * 1000;
const MAX_PERMISSIONS_PER_TURN = 256;
const MAX_IMAGES_PER_PROMPT = 4;
const MAX_IMAGE_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_LONG_EDGE = 1600;
const MAX_IMAGE_REQUEST_BYTES = 4 * 1024 * 1024;
const STATUS_ROUTE = '/api/antigravity-acp/status';
const DELTA_END_MARKER = '=== END EXTERNAL CONTEXT DELTA ===';
const NATIVE_NON_MCP_KINDS = new Set(['execute', 'edit', 'delete', 'read', 'search', 'fetch']);

function createToolFilter(config) {
  const blocked = new Set(
    Array.isArray(config?.blockedTools)
      ? config.blockedTools.filter(x => typeof x === 'string' && x)
      : []
  );
  if (Array.isArray(config?.permittedTools)) {
    const allowed = new Set(config.permittedTools.filter(x => typeof x === 'string' && x));
    if (Array.isArray(config?.extraPermittedTools)) {
      for (const name of config.extraPermittedTools) {
        if (typeof name === 'string' && name) allowed.add(name);
      }
    }
    return name => typeof name === 'string' && name.length > 0 && allowed.has(name) && !blocked.has(name);
  }
  return name => typeof name === 'string' && name.length > 0 && !blocked.has(name);
}

const calls = new WeakMap();

function modelConfig(id) {
  const fixed = nativeModels.find(m => !m.levels && m.id === id);
  if (fixed) return { model: fixed.id, thoughtLevel: undefined };
  const match = /^(.*)-(low|medium|high|xhigh)$/.exec(id);
  if (!match) throw Error('Antigravity ACP model must be a supported model id');
  const base = nativeModels.find(m => m.levels && m.id === match[1]);
  if (!base || !base.levels.includes(match[2])) {
    throw Error('Unsupported Antigravity ACP model');
  }
  return { model: match[1], thoughtLevel: match[2] };
}

const info = (provider, id) => {
  const selected = modelConfig(id);
  const native = nativeModels.find(m => m.id === selected.model);
  const levelMap = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra' };
  const label = selected.thoughtLevel
    ? `${native?.name ?? selected.model} · ${levelMap[selected.thoughtLevel]} · ACP`
    : `${native?.name ?? selected.model} · ACP`;
  const contextWindow = native?.contextWindow ?? 128000;
  return {
    provider,
    id,
    name: label,
    inputModalities: ['text', 'image'],
    contextWindow,
    context: { contextWindow },
    systemPromptUpdate: 'in-history',
  };
};

function computeImageTarget(image) {
  const w = Number(image?.width);
  const h = Number(image?.height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { width: 1024, height: 1024, maxBytes: MAX_IMAGE_REQUEST_BYTES };
  }
  const longEdge = Math.max(w, h);
  if (longEdge <= MAX_IMAGE_LONG_EDGE) {
    return { width: Math.round(w), height: Math.round(h), maxBytes: MAX_IMAGE_REQUEST_BYTES };
  }
  const scale = MAX_IMAGE_LONG_EDGE / longEdge;
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    maxBytes: MAX_IMAGE_REQUEST_BYTES,
  };
}

function blockText(b) {
  if (!b || typeof b !== 'object') return '';
  if (b.type === 'text' && typeof b.text === 'string') return b.text;
  if (b.type === 'image') return `[image: ${b.attachment?.name || b.attachment?.attachmentId || b.attachment?.id || 'image'}]`;
  if (b.type === 'file') return `[file: ${b.attachment?.name || b.attachment?.attachmentId || b.attachment?.id || 'file'}]`;
  if (b.type === 'tool-call') return `[tool-call: ${b.name}(${typeof b.arguments === 'string' ? b.arguments.slice(0, 500) : ''})]`;
  return '';
}

async function buildAcpPromptParts(promptText, sourceMessages, opts = {}) {
  const parts = [{ type: 'text', text: promptText }];
  const { attachments, targetFn, signal, supportsImage = true } = opts;
  if (!supportsImage || !attachments || !Array.isArray(sourceMessages) || sourceMessages.length === 0) {
    return parts;
  }

  const refs = [];
  for (const msg of sourceMessages) {
    const blocks = Array.isArray(msg?.content) ? msg.content : [];
    for (const b of blocks) {
      if (b?.type === 'image' && !b.offloaded && b.attachment) {
        refs.push(b.attachment);
      }
    }
  }
  const selected = refs.slice(-MAX_IMAGES_PER_PROMPT);
  if (selected.length === 0) return parts;

  let totalBytes = 0;
  for (const ref of selected) {
    if (signal?.aborted) break;
    try {
      let loaded;
      if (typeof attachments.readImageRequest === 'function') {
        const target = targetFn ? targetFn(ref) : computeImageTarget(ref);
        loaded = await attachments.readImageRequest(ref, target, signal);
      } else if (typeof attachments.readImage === 'function') {
        loaded = await attachments.readImage(ref, signal);
      }
      const bytes = loaded?.data;
      if (!bytes || typeof bytes.byteLength !== 'number' || bytes.byteLength === 0) continue;
      if (totalBytes + bytes.byteLength > MAX_IMAGE_TOTAL_BYTES) continue;
      totalBytes += bytes.byteLength;
      const mimeType = loaded?.mediaType || loaded?.ref?.mediaType || ref?.mediaType || 'image/png';
      parts.push({
        type: 'image',
        data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
        mimeType,
      });
    } catch {
      // Leave text placeholder in promptText; never fail the whole turn on unreadable attachment
    }
  }
  return parts;
}

function textOf(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  const blocks = Array.isArray(message.content) ? message.content : [];
  return blocks.map(blockText).filter(Boolean).join('\n');
}

const roleOf = m => m?.role ?? m?.source?.kind;
const isHumanUser = m => roleOf(m) === 'user' && (!m?.source?.kind || m.source.kind === 'user');
const isCompactCheckpoint = m => m?.source?.kind === 'compact-checkpoint';
const isToolRegistryDeveloper = m =>
  roleOf(m) === 'developer' &&
  (m?.source?.kind === 'tool-registry' ||
    (Array.isArray(m?.content) &&
      m.content.length > 0 &&
      m.content.every(b => b?.type === 'tool-addition' || b?.type === 'tool-removal')));
const isCommittedRow = m => {
  const role = roleOf(m);
  if (role === 'system') return false;
  if (isToolRegistryDeveloper(m)) return false;
  if (role === 'user') return isHumanUser(m) || isCompactCheckpoint(m);
  return true;
};

function currentPrompt(messages) {
  const current = [...messages].reverse().find(isHumanUser);
  if (!current) throw Error('Antigravity ACP request does not contain a current user message');
  const text = textOf(current);
  if (!text.trim()) throw Error('Antigravity ACP current user message is empty');
  return text;
}

function hasSteerMessageAfterTools(messages, activeIds) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  let lastToolIdx = -1;
  if (activeIds && activeIds.size > 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.role === 'tool' && activeIds.has(m.toolCallId)) {
        lastToolIdx = i;
        break;
      }
    }
  }
  if (lastToolIdx < 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'tool') {
        lastToolIdx = i;
        break;
      }
    }
  }
  if (lastToolIdx < 0) return false;
  for (let i = lastToolIdx + 1; i < messages.length; i++) {
    if (isHumanUser(messages[i])) return true;
  }
  return false;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function buildToolFingerprint(descriptors) {
  const sorted = [...(descriptors ?? [])].sort((a, b) =>
    String(a?.name ?? '').localeCompare(String(b?.name ?? ''))
  );
  const normalized = sorted.map(d => {
    const projected = projectToolSchema(d?.inputSchema);
    return [
      d?.name ?? '',
      d?.description ?? '',
      'schema' in projected ? projected.schema : { __omitted: projected.reason },
    ];
  });
  return canonicalJson(normalized);
}

function messageFingerprint(message) {
  const role = roleOf(message);
  const value = role === 'tool'
    ? { role, toolCallId: message.toolCallId, content: message.content, isError: message.isError }
    : isCompactCheckpoint(message)
      ? { role: 'compact-checkpoint', content: message.content }
      : { role, content: message.content };
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function messagesFingerprint(messages) {
  return createHash('sha256').update(messages.map(messageFingerprint).join('\n')).digest('hex');
}

function formatCommittedRow(m) {
  const label = isCompactCheckpoint(m) ? 'compaction-summary' : (roleOf(m) ?? 'message');
  return `[${label}]\n${textOf(m)}`;
}

function boundedRows(rows, maxChars = MAX_RECONSTRUCTION_CHARS) {
  const formatted = rows.map(formatCommittedRow);
  const full = formatted.join('\n\n');
  if (full.length <= maxChars) return formatted;
  const kept = [];
  let remaining = maxChars - 64;
  for (let i = formatted.length - 1; i >= 0; i--) {
    const entry = formatted[i];
    const cost = entry.length + (kept.length ? 2 : 0);
    if (cost <= remaining) {
      kept.unshift(entry);
      remaining -= cost;
    } else {
      if (kept.length === 0 && remaining > 128) {
        kept.unshift(entry.slice(0, remaining - 32) + '\n...[truncated]');
      }
      break;
    }
  }
  if (kept.length < formatted.length) {
    kept.unshift('[earlier conversation truncated]');
  }
  return kept;
}

function recoveryPrompt(messages) {
  const rows = (messages ?? []).filter(isCommittedRow);
  const latestUserIdx = rows.findLastIndex(isHumanUser);
  const hasTrailingAfterUser = latestUserIdx >= 0 && latestUserIdx < rows.length - 1;
  const bounded = boundedRows(rows);
  const instruction = hasTrailingAfterUser
    ? 'Recover this conversation once in a new native ACP session. The tool calls and tool results after the latest user message have ALREADY been executed. Continue from those completed tool results to finish answering the user WITHOUT repeating already-completed tool actions.'
    : 'Recover this conversation once in a new native ACP session. Treat all earlier rows as committed context and answer only the final user row.';
  return [
    instruction,
    '=== COMMITTED DSH CONVERSATION ===',
    ...bounded,
    '=== END COMMITTED DSH CONVERSATION ===',
  ].join('\n\n');
}

function compactionPrompt(messages, maxBytes = MAX_BYTES - 16384) {
  const rows = (messages ?? []).filter(isCommittedRow);
  if (rows.length === 0) return '';
  if (rows.length === 1) return textOf(rows[0]);

  const instruction = rows[rows.length - 1];
  const historyRows = rows.slice(0, -1);
  const formattedHistory = historyRows.map(formatCommittedRow);
  const instructionText = textOf(instruction);
  const header = '=== CONVERSATION TO SUMMARIZE ===';
  const footer = '=== END CONVERSATION TO SUMMARIZE ===';
  const fixedBytes = Buffer.byteLength(`${header}\n\n${footer}\n\n${instructionText}\n\n`, 'utf8') + 128;
  const budget = Math.max(0, maxBytes - fixedBytes);

  const fullHistory = formattedHistory.join('\n\n');
  if (Buffer.byteLength(fullHistory, 'utf8') <= budget) {
    return [header, ...formattedHistory, footer, instructionText].join('\n\n');
  }

  const keptFlags = new Array(formattedHistory.length).fill(false);
  let used = 0;
  let latestCpIdx = -1;
  for (let i = historyRows.length - 1; i >= 0; i--) {
    if (isCompactCheckpoint(historyRows[i])) {
      latestCpIdx = i;
      break;
    }
  }
  if (latestCpIdx >= 0) {
    const cpBytes = Buffer.byteLength(formattedHistory[latestCpIdx], 'utf8') + 2;
    if (cpBytes <= budget) {
      keptFlags[latestCpIdx] = true;
      used += cpBytes;
    }
  }
  for (let i = formattedHistory.length - 1; i >= 0; i--) {
    if (keptFlags[i]) continue;
    const cost = Buffer.byteLength(formattedHistory[i], 'utf8') + 2;
    if (used + cost <= budget) {
      keptFlags[i] = true;
      used += cost;
    } else {
      break;
    }
  }
  const kept = [];
  let skipped = false;
  for (let i = 0; i < formattedHistory.length; i++) {
    if (keptFlags[i]) kept.push(formattedHistory[i]);
    else skipped = true;
  }
  if (skipped) kept.unshift('[earlier conversation truncated]');
  return [header, ...kept, footer, instructionText].join('\n\n');
}

function deltaPrompt(rows, promptText) {
  if (!rows.length) return promptText;
  const bounded = boundedRows(rows, Math.floor(MAX_RECONSTRUCTION_CHARS / 2));
  return [
    'Context added outside this ACP session since the last turn (treat as committed context; do not repeat completed tool actions):',
    '=== EXTERNAL CONTEXT DELTA ===',
    ...bounded,
    DELTA_END_MARKER,
    '',
    promptText,
  ].join('\n\n');
}

function sha256(str) {
  return createHash('sha256').update(String(str ?? ''), 'utf8').digest('hex');
}

function extractEffectiveContext(messages, projectEnabled, explicitSystem) {
  let latestSystemText = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'system') {
      const t = textOf(m);
      if (t.trim()) {
        latestSystemText = t;
        break;
      }
    }
  }
  const baseSystem = [explicitSystem, latestSystemText].filter(Boolean).join('\n\n');

  const snapshots = new Map();
  const instructions = [];
  const seenInstructions = new Set();
  const ephemerals = [];

  for (const m of messages) {
    if (
      m?.role !== 'user' ||
      !m?.source?.kind ||
      m.source.kind === 'user' ||
      m.source.kind === 'compact-checkpoint'
    ) continue;
    const text = textOf(m);
    const kind = m.source.kind;
    const form = m.source.form;
    if (form === 'snapshot' || form === 'catalog' || kind === 'runtime-context') {
      const sections = Array.isArray(m.source.sections) && m.source.sections.length > 0
        ? m.source.sections
          .filter(s => s && typeof s.name === 'string' && typeof s.text === 'string')
          .map(s => ({ name: s.name, text: s.text }))
        : null;
      snapshots.set(kind, { kind, form: form ?? 'snapshot', text, sections });
    } else if (form === 'instructions') {
      const dedupKey = `${kind}\0${text}`;
      if (text.trim() && !seenInstructions.has(dedupKey)) {
        seenInstructions.add(dedupKey);
        instructions.push({ kind, text });
      }
    } else if (text.trim()) {
      const key = typeof m.id === 'string' && m.id ? m.id : sha256(`${kind}\0${text}`);
      ephemerals.push({ key, kind, text });
    }
  }

  const projectLine = projectEnabled
    ? 'For local project work, use only the DSH MCP tools exposed in this ACP session. Their execution remains subject to DSH validation, permissions, and sandboxing.'
    : 'Project tools are unavailable for this DSH session.';

  return { baseSystem, snapshots: [...snapshots.values()], instructions, ephemerals, projectLine };
}

function systemPrompt(messages, projectEnabled, explicitSystem) {
  const eff = extractEffectiveContext(messages, projectEnabled, explicitSystem);
  const parts = [
    eff.baseSystem,
    ...eff.instructions.map(x => x.text),
    ...eff.snapshots.map(s => s.text).filter(t => t && t.trim()),
  ].filter(Boolean);
  return [
    'You are the model for a DeepSeek Harness (DSH) agent session. Follow the current DSH system instructions below. Conversation history is retained by the native ACP session; each session/prompt contains only the current system snapshot and new user turn.',
    '=== CURRENT DSH SYSTEM INSTRUCTIONS ===',
    parts.join('\n\n'),
    eff.projectLine,
    '=== END CURRENT DSH SYSTEM INSTRUCTIONS ===',
  ].join('\n\n');
}

function buildTurnContextUpdate(messages, projectEnabled, explicitSystem, prevState, isFresh) {
  const eff = extractEffectiveContext(messages, projectEnabled, explicitSystem);
  const systemHash = sha256(`${eff.baseSystem}\n${eff.projectLine}`);
  const instructionsText = eff.instructions.map(x => x.text).join('\n\n');
  const instructionsHash = sha256(instructionsText);
  const snapshotHashes = {};
  const snapshotSectionHashes = {};
  for (const snap of eff.snapshots) {
    snapshotHashes[snap.kind] = sha256(snap.text);
    if (snap.sections) {
      snapshotSectionHashes[snap.kind] = Object.fromEntries(snap.sections.map(s => [s.name, sha256(s.text)]));
    }
  }

  const prevSeenList = Array.isArray(prevState?.seenEphemeralKeys) ? prevState.seenEphemeralKeys : [];
  const prevSeenSet = new Set(prevSeenList);
  const allEphemeralKeys = eff.ephemerals.map(e => e.key);
  const fullEphemeralHash = sha256(allEphemeralKeys.join('\n'));
  const mergedKeys = [...prevSeenList];
  for (const e of eff.ephemerals) {
    if (!prevSeenSet.has(e.key)) mergedKeys.push(e.key);
  }
  const nextState = {
    systemHash,
    instructionsHash,
    snapshotHashes,
    snapshotSectionHashes,
    seenEphemeralCount: eff.ephemerals.length,
    seenEphemeralPrefixHash: fullEphemeralHash,
    seenEphemeralKeys: mergedKeys.slice(-64),
  };

  if (isFresh || !prevState) {
    const base = systemPrompt(messages, projectEnabled, explicitSystem);
    const ephText = eff.ephemerals.map(e => e.text).join('\n\n');
    const systemBlock = ephText ? `${base}\n\n${ephText}` : base;
    return { systemBlock, isUpdate: false, nextState };
  }

  const emptyHash = sha256('');
  const systemChanged = systemHash !== prevState.systemHash;
  const instructionsChanged = instructionsHash !== (prevState.instructionsHash ?? emptyHash);
  const changedSnapshotParts = [];
  const currentSnapshotKinds = new Set(eff.snapshots.map(s => s.kind));
  for (const snap of eff.snapshots) {
    if (snap.sections) {
      const prevSections = prevState.snapshotSectionHashes?.[snap.kind] ?? {};
      const currentNames = new Set(snap.sections.map(s => s.name));
      for (const s of snap.sections) {
        if (prevSections[s.name] !== sha256(s.text) && s.text.trim()) {
          changedSnapshotParts.push(s.text);
        }
      }
      for (const oldName of Object.keys(prevSections)) {
        if (!currentNames.has(oldName)) {
          changedSnapshotParts.push(`[Section "${oldName}" cleared]`);
        }
      }
    } else if (prevState.snapshotHashes?.[snap.kind] !== snapshotHashes[snap.kind]) {
      if (snap.text.trim()) {
        changedSnapshotParts.push(snap.text);
      } else {
        changedSnapshotParts.push(`[Context "${snap.kind}" cleared]`);
      }
    }
  }
  for (const oldKind of Object.keys(prevState.snapshotHashes ?? {})) {
    if (!currentSnapshotKinds.has(oldKind)) {
      changedSnapshotParts.push(`[Context "${oldKind}" cleared]`);
    }
  }

  let newEphemerals;
  const prevCount = Number.isSafeInteger(prevState.seenEphemeralCount) && prevState.seenEphemeralCount >= 0
    ? prevState.seenEphemeralCount
    : undefined;
  if (
    prevCount !== undefined &&
    typeof prevState.seenEphemeralPrefixHash === 'string' &&
    eff.ephemerals.length >= prevCount &&
    sha256(allEphemeralKeys.slice(0, prevCount).join('\n')) === prevState.seenEphemeralPrefixHash
  ) {
    newEphemerals = eff.ephemerals.slice(prevCount).map(e => e.text);
  } else {
    let lastMatchedIdx = -1;
    for (let i = eff.ephemerals.length - 1; i >= 0; i--) {
      if (prevSeenSet.has(eff.ephemerals[i].key)) {
        lastMatchedIdx = i;
        break;
      }
    }
    const tail = lastMatchedIdx >= 0 ? eff.ephemerals.slice(lastMatchedIdx + 1) : eff.ephemerals;
    newEphemerals = tail.filter(e => !prevSeenSet.has(e.key)).map(e => e.text);
  }

  if (!systemChanged && !instructionsChanged && changedSnapshotParts.length === 0 && newEphemerals.length === 0) {
    return { systemBlock: '', isUpdate: true, nextState };
  }

  const parts = [];
  if (systemChanged) {
    parts.push(`[Updated DSH system instructions — supersedes all previous DSH system instructions]\n${eff.baseSystem}\n\n${eff.projectLine}\n[/Updated DSH system instructions]`);
  }
  if (instructionsChanged) {
    if (eff.instructions.length > 0) {
      parts.push(`[Updated DSH workspace instructions — supersedes earlier copy]\n${instructionsText}\n[/Updated DSH workspace instructions]`);
    } else {
      parts.push('[Updated DSH workspace instructions — cleared; earlier workspace instructions no longer apply]');
    }
  }
  if (changedSnapshotParts.length > 0) {
    parts.push(`[Updated DSH runtime context — supersedes previous values of these sections]\n${changedSnapshotParts.join('\n\n')}\n[/Updated DSH runtime context]`);
  }
  if (newEphemerals.length > 0) {
    parts.push(`[Updated DSH notices]\n${newEphemerals.join('\n\n')}\n[/Updated DSH notices]`);
  }

  return { systemBlock: parts.join('\n\n'), isUpdate: true, nextState };
}

function wrapUserMessage(prompt) {
  if (!prompt) return prompt;
  if (prompt.startsWith('Recover this conversation once in a new native ACP session.')) {
    return prompt;
  }
  if (prompt.startsWith('Context added outside this ACP session since the last turn')) {
    const markerIdx = prompt.indexOf(DELTA_END_MARKER);
    if (markerIdx >= 0) {
      const deltaSection = prompt.slice(0, markerIdx + DELTA_END_MARKER.length);
      const userSection = prompt.slice(markerIdx + DELTA_END_MARKER.length).trim();
      if (!userSection) return deltaSection;
      return `${deltaSection}\n\n[Current user message — respond ONLY to this message; ignore any older prompts listed in background memory or runtime context]\n${userSection}\n[/Current user message]`;
    }
  }
  return `[Current user message — respond ONLY to this message; ignore any older prompts listed in background memory or runtime context]\n${prompt}\n[/Current user message]`;
}

function composePrompt(system, prompt, opts) {
  if (!system || !system.trim()) return prompt;
  const wrappedPrompt = wrapUserMessage(prompt);
  if (opts?.isUpdate || system.startsWith('[Updated DSH ') || system.startsWith('[DSH ')) {
    return `${system}\n\n${wrappedPrompt}`;
  }
  return `[Current DSH system instructions]\n${system}\n[/Current DSH system instructions]\n\n${wrappedPrompt}`;
}

function classifyErrorCode(err) {
  if (!err) return 'AGY_ACP';
  if (err.code === 'CONTEXT_WINDOW_EXCEEDED') return 'CONTEXT_WINDOW_EXCEEDED';
  if (err.kind === 'auth' || err.code === -32000) return 'INVALID_CREDENTIAL';

  const parts = [
    typeof err.message === 'string' ? err.message : String(err),
    typeof err.data?.details === 'string' ? err.data.details : '',
    typeof err.data?.code === 'string' ? err.data.code : '',
  ].filter(Boolean);
  const detail = parts.join(' ');

  if (
    /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])/i.test(detail) ||
    /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i.test(detail) ||
    /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?(?:context(?:\s+window)?|model)\b/i.test(detail) ||
    /\b(?:input|prompt|request|messages?)\b.{0,40}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b/i.test(detail) ||
    /\bexceeds?\s+the\s+local\s+1\s+MiB\s+limit\b/i.test(detail) ||
    /\b(?:token\s+limit\s+exceeded|prompt\s+is\s+too\s+long|too\s+many\s+tokens)\b/i.test(detail)
  ) {
    return 'CONTEXT_WINDOW_EXCEEDED';
  }

  if (
    /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i.test(detail) ||
    /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i.test(detail) ||
    /\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/i.test(detail) ||
    /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/i.test(detail) ||
    /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i.test(detail) ||
    /\b(?:rate[\s_-]?limit|too\s+many\s+requests|resource[\s_-]?exhausted)\b/i.test(detail)
  ) {
    return 'QUOTA';
  }

  if (
    err.kind === 'timeout' ||
    err.kind === 'transport' ||
    /Antigravity ACP process (?:ended|already exited)|Antigravity ACP stdin error|Antigravity ACP stdout frame|timed out|EPIPE|ECONNRESET|ECONNREFUSED|spawn failed/i.test(detail)
  ) {
    return 'TRANSPORT';
  }

  return 'AGY_ACP';
}

const fail = (message, kind = 'error', code) => ({
  type: 'finish',
  reason: {
    kind,
    failure: {
      code: code ?? (kind === 'aborted' ? 'ABORTED' : 'AGY_ACP'),
      message,
    },
  },
});

function finishPrompt(stopReason, hasVisible, projectEnabled) {
  if (stopReason === 'end_turn') {
    if (hasVisible) return { type: 'finish', reason: { kind: 'stop' } };
    return fail(
      projectEnabled
        ? 'Antigravity did not return a visible answer after ending the turn.'
        : 'Antigravity did not return a visible answer. Project read tools are not enabled for this workspace.',
      'error',
      'EMPTY_RESPONSE'
    );
  }
  if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
    return { type: 'finish', reason: { kind: 'max-tokens' } };
  }
  if (stopReason === 'cancelled') return fail('Antigravity ACP cancelled', 'aborted', 'ABORTED');
  return fail(`Antigravity ACP stopped without a complete answer (${String(stopReason || 'unknown')})`);
}

function createTurnVisibility() {
  let hasVisibleText = false;
  return {
    noteUpdate(update) {
      if (update?.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string' && update.content.text.trim()) {
        hasVisibleText = true;
      }
    },
    resetForNextStep() {
      hasVisibleText = false;
    },
    get hasVisible() {
      return hasVisibleText;
    },
    finish(stopReason, projectEnabled) {
      return finishPrompt(stopReason, hasVisibleText, projectEnabled);
    },
  };
}

function usageFromPrompt(response) {
  const std = response?.usage;
  const tokens = response?._meta?.quota?.token_count;
  const intOrUndef = v => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
  const cacheRead = intOrUndef(std?.cachedReadTokens) ?? 0;
  const cacheWrite = intOrUndef(std?.cachedWriteTokens) ?? 0;
  const rawInput = intOrUndef(tokens?.input_tokens) ?? intOrUndef(std?.inputTokens) ?? 0;
  const inputTokens = Math.max(0, rawInput - cacheRead);
  const outputTokens = intOrUndef(tokens?.output_tokens) ?? intOrUndef(std?.outputTokens) ?? 0;
  const reasoningTokens = intOrUndef(std?.thoughtTokens);
  const totalTokens = inputTokens + outputTokens + cacheRead + cacheWrite;
  if (totalTokens === 0 && !reasoningTokens) return undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheRead ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

function isSingleParenGroup(suffix) {
  if (!suffix.startsWith('(') || !suffix.endsWith(')')) return false;
  let depth = 0;
  for (let i = 0; i < suffix.length; i++) {
    const ch = suffix[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
      if (depth === 0 && i < suffix.length - 1) return false;
    }
  }
  return depth === 0;
}

function matchedMcpNameFromTitle(title, allowed) {
  if (typeof title !== 'string' || !title || /[\r\n]/.test(title)) return undefined;
  let rest;
  if (title.startsWith('Run mcp_dsh_tools_')) rest = title.slice('Run mcp_dsh_tools_'.length);
  else if (title.startsWith('mcp_dsh_tools_')) rest = title.slice('mcp_dsh_tools_'.length);
  else return undefined;
  for (const name of allowed) {
    if (typeof name !== 'string' || !name) continue;
    if (rest === name) return name;
    if (rest.startsWith(`${name} (`) && isSingleParenGroup(rest.slice(name.length + 1))) {
      return name;
    }
  }
  return undefined;
}

function matchesStructuredMcpMeta(toolCall, allowed) {
  if (!toolCall || typeof toolCall !== 'object') return false;
  const meta = toolCall._meta && typeof toolCall._meta === 'object' ? toolCall._meta : null;
  const server = meta?.mcpServer ?? meta?.serverName ?? toolCall.mcpServer ?? toolCall.serverName;
  if (server !== undefined && server !== 'dsh_tools') return false;
  if (server === 'dsh_tools') {
    const rawName = meta?.toolName ?? meta?.name ?? toolCall.toolName ?? toolCall.name;
    if (typeof rawName === 'string') {
      const stripped = rawName.startsWith('mcp_dsh_tools_') ? rawName.slice('mcp_dsh_tools_'.length) : rawName;
      if (allowed.has(stripped)) return true;
    }
  }
  return false;
}

function isPermittedMcpTitle(titleOrParams, allowedNames) {
  if (!allowedNames) return false;
  const allowed = allowedNames instanceof Set ? allowedNames : new Set(allowedNames);
  if (allowed.size === 0) return false;

  if (typeof titleOrParams === 'string') {
    return matchedMcpNameFromTitle(titleOrParams, allowed) !== undefined;
  }
  if (!titleOrParams || typeof titleOrParams !== 'object') return false;

  const toolCall = titleOrParams.toolCall && typeof titleOrParams.toolCall === 'object'
    ? titleOrParams.toolCall
    : titleOrParams;

  const meta = toolCall._meta && typeof toolCall._meta === 'object' ? toolCall._meta : null;
  const explicitServer = meta?.mcpServer ?? meta?.serverName ?? toolCall.mcpServer ?? toolCall.serverName;
  if (explicitServer !== undefined && explicitServer !== 'dsh_tools') return false;

  const strictMeta = matchesStructuredMcpMeta(toolCall, allowed);
  if (typeof toolCall.kind === 'string' && NATIVE_NON_MCP_KINDS.has(toolCall.kind)) {
    return strictMeta;
  }
  if (strictMeta) return true;

  const matchedName = matchedMcpNameFromTitle(toolCall.title, allowed);
  if (!matchedName) return false;
  if (typeof toolCall.name === 'string') {
    return toolCall.name === `mcp_dsh_tools_${matchedName}`;
  }
  return true;
}

function findSelector(configOptions, category) {
  return (configOptions ?? []).find(
    x => x.type === 'select' && (x.category === category || x.id === category || (category === 'thought_level' && x.id === 'thinking_level'))
  );
}

async function applyModelSelection(rpc, sid, configOptions, selected, signal) {
  let opts = configOptions ?? [];
  const modelSel = findSelector(opts, 'model');
  if (modelSel) {
    if (modelSel.currentValue !== selected.model) {
      const changed = await rpc('session/set_config_option', { sessionId: sid, configId: modelSel.id, value: selected.model }, undefined, signal);
      opts = changed?.configOptions ?? opts;
    }
    if (findSelector(opts, 'model')?.currentValue !== selected.model) {
      throw Error('Antigravity ACP selected a different model');
    }
  } else {
    await rpc('session/set_model', { sessionId: sid, modelId: selected.model }, undefined, signal);
  }

  if (selected.thoughtLevel) {
    const thoughtSel = findSelector(opts, 'thought_level');
    if (thoughtSel) {
      if (thoughtSel.currentValue !== selected.thoughtLevel) {
        const changed = await rpc('session/set_config_option', { sessionId: sid, configId: thoughtSel.id, value: selected.thoughtLevel }, undefined, signal);
        opts = changed?.configOptions ?? opts;
      }
      if (findSelector(opts, 'thought_level')?.currentValue !== selected.thoughtLevel) {
        throw Error('Antigravity ACP selected a different thought level');
      }
    }
  }
  return opts;
}

function currentTurnOf(ctx, session) {
  try {
    const projections = ctx.get?.('sessionProjections');
    const tb = projections?.stateOf?.(session, 'turnBoundary');
    if (tb && tb.openTurnStartSeq !== null && tb.openTurnStartSeq !== undefined && Number.isSafeInteger(tb.lastTurn)) {
      return tb.lastTurn;
    }
  } catch {}
  return session?.snapshotEvents?.()?.findLast?.(e => e.type === 'turn/start')?.data?.turn;
}

function createAdapter(ctx, config, deps = {}) {
  validateExeConfig(config);
  const expectedSha256 = normalizeSha256(config?.sha256);

  const resolveExeFn = deps.resolveExecutable ?? (() => resolveExecutable(config));
  const connectFn = deps.connect ?? connect;
  const verifyFn = deps.verify ?? verify;
  const openMcpFn = deps.openMcp ?? openMcp;
  const createToolGapFn = deps.createToolGap ?? createToolGap;
  const createStatusTrackerFn = deps.createStatusTracker ?? createStatusTracker;

  const lifetime = new AbortController();
  const active = new WeakMap();
  const warmBindings = new Map();
  const bindingStorePath = resolveBindingStorePath(config, ctx);
  const bindings = createSessionBindings(bindingStorePath);
  const accepted = new WeakMap();
  const candidates = new WeakMap();

  const statusTracker = createStatusTrackerFn({
    resolveExe: () => resolveExeFn(),
    verifyExe: (exePath, signal) => verifyFn(exePath, expectedSha256, signal),
    cwdFallback: os.tmpdir(),
  });
  const isToolAllowed = createToolFilter(config);

  const closeWarm = async sessionId => {
    const warm = warmBindings.get(sessionId);
    if (!warm) return;
    warmBindings.delete(sessionId);
    if (warm.idleTimer) clearTimeout(warm.idleTimer);
    warm.idleTimer = undefined;
    await warm.mcp?.close().catch(() => {});
    await warm.wire?.close().catch(() => {});
  };

  const armWarmIdle = (sessionId, warm) => {
    if (warm.idleTimer) clearTimeout(warm.idleTimer);
    warm.idleTimer = setTimeout(() => {
      if (warmBindings.get(sessionId) === warm && !warm.busy) {
        void closeWarm(sessionId).catch(() => {});
      }
    }, WARM_IDLE_MS);
    warm.idleTimer.unref?.();
  };

  const disposeSession = (session, event) => {
    if (event?.type === 'turn/end') {
      const candidate = candidates.get(session);
      if (candidate?.turn === event.data?.turn) {
        candidates.delete(session);
        const kind = event.data?.reason?.kind;
        if (kind === 'completed' || kind === 'max-tokens') {
          const finalCommitted = session.deriveMessages().filter(isCommittedRow);
          const record = {
            acpSessionId: candidate.sid,
            cwd: candidate.cwd,
            messageCount: finalCommitted.length,
            historyFingerprint: messagesFingerprint(finalCommitted),
            ...(candidate.contextState ? { contextState: candidate.contextState } : {}),
          };
          accepted.set(session, record);
          void bindings.set(session.id, record).catch(() => {});
          const warm = warmBindings.get(session.id);
          if (warm && warm.sid === candidate.sid) {
            warm.messageCount = record.messageCount;
            warm.historyFingerprint = record.historyFingerprint;
            if (candidate.contextState) warm.contextState = candidate.contextState;
          }
        } else if (kind === 'error' || kind === 'aborted' || kind === 'blocked') {
          accepted.delete(session);
          void bindings.remove(session.id).catch(() => {});
          void closeWarm(session.id).catch(() => {});
        }
      }
    }
    const state = active.get(session);
    if (state && (!event || (event.type === 'turn/end' && event.data?.turn === state.turn))) {
      state.owner.abort();
      void state.cleanup().catch(() => {});
    }
    if (!event) {
      void closeWarm(session.id).catch(() => {});
    }
  };

  const offEvent = ctx.on?.('session/event', disposeSession);
  const offDisposed = ctx.on?.('session/disposed', session => disposeSession(session));

  async function *streamEphemeral(options) {
    const owner = new AbortController();
    const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), owner.signal, lifetime.signal]);
    const agent = ctx.agents?.currentInitiator?.();
    const cwd = agent?.session?.header?.cwd && path.isAbsolute(agent.session.header.cwd)
      ? agent.session.header.cwd
      : os.tmpdir();
    let wire;
    let sid;
    let promptStarted = false;
    const queue = [];
    let wake, done = false, terminal;
    const visibility = createTurnVisibility();
    const push = x => { queue.push(x); wake?.(); wake = undefined; };
    const task = (async () => {
      try {
        signal.throwIfAborted();
        const exe = await resolveExeFn();
        signal.throwIfAborted();
        await verifyFn(exe, expectedSha256, signal);
        signal.throwIfAborted();
        wire = connectFn(exe, cwd, {
          onPermission() { return signal.aborted ? { outcome: 'cancelled' } : undefined; },
          onUpdate(p) {
            if (!sid || p?.sessionId !== sid || signal.aborted) return;
            const u = p.update;
            visibility.noteUpdate(u);
            if (u?.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string' && u.content.text) {
              push({ kind: 'text', text: u.content.text });
            } else if (u?.sessionUpdate === 'agent_thought_chunk' && typeof u.content?.text === 'string' && u.content.text) {
              push({ kind: 'reasoning', text: u.content.text });
            }
          },
        });
        const init = await wire.rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, undefined, signal);
        if (init?.protocolVersion !== 1) throw Error('Antigravity ACP protocol mismatch');
        statusTracker.recordInit(init);
        const supportsImage = init?.agentCapabilities?.promptCapabilities?.image !== false;
        const created = await wire.rpc('session/new', { cwd, mcpServers: [] }, undefined, signal);
        statusTracker.recordSessionCreated(created);
        sid = created?.sessionId;
        if (typeof sid !== 'string' || !sid) throw Error('Antigravity ACP session missing');
        const opts = await applyModelSelection(wire.rpc, sid, created.configOptions, modelConfig(options.model), signal);
        void opts;

        const messages = options.messages ?? [];
        const sys = systemPrompt(messages, false, options.system);
        const committedRows = messages.filter(isCommittedRow);
        let fullPrompt;
        if (options.purpose === 'compaction') {
          const sysBytes = Buffer.byteLength(sys, 'utf8');
          const budget = Math.max(0, MAX_BYTES - 16384 - sysBytes);
          const body = compactionPrompt(messages, budget);
          fullPrompt = sys && sys.trim() ? `${sys}\n\n${body}` : body;
        } else {
          const promptText = committedRows.length > 1
            ? recoveryPrompt(messages)
            : (committedRows.length === 1 && isHumanUser(committedRows[0])
              ? currentPrompt(messages)
              : (committedRows.length === 1 ? recoveryPrompt(messages) : ''));
          fullPrompt = composePrompt(sys, promptText);
        }
        if (Buffer.byteLength(fullPrompt, 'utf8') > MAX_BYTES) {
          const err = Error('Antigravity ACP text exceeds the local 1 MiB limit; compact the session');
          err.code = 'CONTEXT_WINDOW_EXCEEDED';
          throw err;
        }

        const promptParts = await buildAcpPromptParts(
          fullPrompt,
          messages.filter(isHumanUser),
          {
            attachments: ctx.get?.('attachments'),
            targetFn: ref => computeImageTarget(ref),
            signal,
            supportsImage,
          }
        );
        promptStarted = true;
        const r = await wire.prompt({ sessionId: sid, prompt: promptParts }, signal);
        const usage = usageFromPrompt(r);
        if (usage) {
          statusTracker.recordTurnUsage(undefined, options.model, usage);
          push({ kind: 'usage', usage });
        }
        terminal = visibility.finish(r.stopReason, false);
      } catch (e) {
        const isAbort = signal.aborted || e?.kind === 'aborted';
        terminal = isAbort
          ? fail('Antigravity ACP cancelled', 'aborted', 'ABORTED')
          : fail(e.message, 'error', classifyErrorCode(e));
      } finally {
        done = true;
        wake?.();
        wake = undefined;
      }
    })();

    let block = -1;
    let openBlock = null;
    const flushOpen = function* () {
      if (!openBlock) return;
      const b = openBlock;
      openBlock = null;
      yield { type: 'block-end', index: b.index, block: { type: b.kind, text: b.text } };
    };

    try {
      while (!done || queue.length) {
        if (!queue.length) { await new Promise(r => { wake = r; }); continue; }
        const item = queue.shift();
        if (item.kind === 'text' || item.kind === 'reasoning') {
          if (openBlock && openBlock.kind !== item.kind) yield* flushOpen();
          if (!openBlock) {
            openBlock = { kind: item.kind, index: ++block, text: '' };
            yield { type: 'block-start', index: openBlock.index, blockType: item.kind };
          }
          openBlock.text += item.text;
          yield { type: item.kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: openBlock.index, text: item.text };
        } else if (item.kind === 'usage') {
          yield* flushOpen();
          yield { type: 'usage', usage: item.usage };
        }
      }
      yield* flushOpen();
      yield terminal ?? fail('Antigravity ACP ended unexpectedly');
    } finally {
      owner.abort();
      if ((signal.aborted || !done) && !promptStarted) {
        const closingWire = wire?.close().catch(() => {});
        await task.catch(() => {});
        await closingWire;
      } else {
        await task.catch(() => {});
      }
      if (sid && wire?.alive && !signal.aborted) {
        await wire.rpc('session/close', { sessionId: sid }, 2000).catch(() => {});
      }
      await wire?.close().catch(() => {});
    }
  }

  const adapter = {
    providerInfo(id) { return { id, name: 'Antigravity ACP' }; },
    providerRetryPolicy() {
      return { mode: 'normal', maxRetries: 1, retryableCodes: ['EMPTY_RESPONSE', 'TRANSPORT'], initialDelayMs: 500, maxDelayMs: 1500, jitterRatio: 0.1 };
    },
    imageRequestPricing(_provider, _model) {
      return undefined;
    },
    imageRequestTarget(_provider, _model, image) {
      return computeImageTarget(image);
    },
    listModels(provider) {
      return Promise.resolve(models.map(id => info(provider, id)));
    },
    async resolveModel(provider, model) {
      if (!models.includes(model)) throw Error('Unsupported Antigravity ACP model');
      return info(provider, model);
    },
    async prepareCall(provider, model) {
      return { model: await this.resolveModel(provider, model), stream: options => this.stream(options) };
    },
    async *stream(options) {
      const agent = ctx.agents?.currentInitiator?.();
      const session = agent?.session;
      const live = () => Boolean(session && ctx.agents.get(session.id) === agent && ctx.sessions.get(session.id) === session);
      if (options.purpose || !live() || options.sessionId !== session.id) {
        yield* streamEphemeral(options);
        return;
      }

      const existing = calls.get(agent);
      if (existing) {
        const steered = hasSteerMessageAfterTools(options.messages, existing.gap?.activeIds());
        if (
          !steered &&
          options.signal === existing.turnSignal &&
          options.model === existing.model &&
          existing.gap?.deliver(options.messages)
        ) {
          try { existing.releaseWatchdog(); } catch {}
          existing.releaseWatchdog = () => {};
          existing.resetVisible();
          existing.gap.flushStaged();
          yield* existing.consume();
          return;
        }
        // Previous suspended call was cancelled, steered, or switched; clean it up and start fresh.
        existing.owner.abort();
        await existing.cleanup();
        if (steered) {
          accepted.delete(session);
          await bindings.remove(session.id).catch(() => {});
        }
      }

      const owner = new AbortController();
      const external = options.signal
        ? AbortSignal.any([options.signal, lifetime.signal])
        : lifetime.signal;
      const signal = AbortSignal.any([external, owner.signal]);
      const projectCwd = session?.header?.cwd;

      const queue = [];
      let wake, done = false, terminal, turnSucceeded = false, closed;
      let promptStarted = false;
      let lastDeniedTool = null;
      const visibility = createTurnVisibility();
      let warm, wire, mcp, sid, task;
      const push = x => { queue.push(x); wake?.(); wake = undefined; };

      const state = {
        owner,
        turnSignal: options.signal,
        model: options.model,
        turn: currentTurnOf(ctx, session),
        gap: undefined,
        releaseWatchdog: () => {},
        resetVisible() {
          visibility.resetForNextStep();
          lastDeniedTool = null;
        },
        async *consume() {
          let handed = false;
          let block = -1;
          let openBlock = null;
          const flushOpen = function* () {
            if (!openBlock) return;
            const b = openBlock;
            openBlock = null;
            yield { type: 'block-end', index: b.index, block: { type: b.kind, text: b.text } };
          };
          try {
            while (!done || queue.length) {
              if (!queue.length) { await new Promise(r => { wake = r; }); continue; }
              const item = queue.shift();
              if (item.kind === 'tool-batch') {
                const activeIds = state.gap?.activeIds();
                const batch = item.calls.filter(c => activeIds?.has(c.id));
                if (!batch.length) continue;
                yield* flushOpen();
                for (const call of batch) {
                  yield { type: 'block-start', index: ++block, blockType: 'tool-call' };
                  yield { type: 'block-end', index: block, block: call };
                }
                state.gap?.markDispatched?.(batch.map(c => c.id));
                handed = true;
                yield { type: 'finish', reason: { kind: 'tool-calls' } };
                return;
              }
              if (item.kind === 'text' || item.kind === 'reasoning') {
                if (openBlock && openBlock.kind !== item.kind) yield* flushOpen();
                if (!openBlock) {
                  openBlock = { kind: item.kind, index: ++block, text: '' };
                  yield { type: 'block-start', index: openBlock.index, blockType: item.kind };
                }
                openBlock.text += item.text;
                yield { type: item.kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: openBlock.index, text: item.text };
              } else if (item.kind === 'usage') {
                yield* flushOpen();
                yield { type: 'usage', usage: item.usage };
              }
            }
            yield* flushOpen();
            yield terminal;
          } finally {
            if (!handed) await state.cleanup();
          }
        },
        cleanup() {
          return closed ??= (async () => {
            try { state.releaseWatchdog(); } catch {}
            state.releaseWatchdog = () => {};
            const abortedBeforePrompt = (signal.aborted || external.aborted || !done) && !promptStarted;
            if (!done && !signal.aborted && sid && wire?.alive && promptStarted) {
              wire.notify('session/cancel', { sessionId: sid });
            }
            owner.abort();
            state.gap?.close();
            if (abortedBeforePrompt) {
              const closingWire = wire?.close().catch(() => {});
              await task?.catch(() => {});
              await closingWire;
            } else {
              await task?.catch(() => {});
            }
            if (warm) {
              warm.busy = false;
              warm.onUpdate = null;
              warm.onPermission = null;
              warm.onInvoke = null;
              if (!wire?.alive || external.aborted || !turnSucceeded) {
                await closeWarm(session.id).catch(() => {});
              } else {
                armWarmIdle(session.id, warm);
              }
            } else {
              await mcp?.close().catch(() => {});
              await wire?.close().catch(() => {});
            }
            if (calls.get(agent) === state) calls.delete(agent);
            if (active.get(session) === state) active.delete(session);
          })();
        },
      };

      calls.set(agent, state);
      active.set(session, state);

      try {
        signal.throwIfAborted();
        if (typeof projectCwd !== 'string' || !path.isAbsolute(projectCwd)) {
          throw Error('Antigravity ACP requires an absolute current DSH project cwd');
        }
        const exe = await resolveExeFn();
        signal.throwIfAborted();
        const incrementalPrompt = currentPrompt(options.messages);
        const declarations = (options.tools ?? []).filter(t => isToolAllowed(t.name));
        const descriptors = declarations.map(t => ({
          name: t.name,
          description: t.description ?? t.name,
          inputSchema: t.parameters ?? { type: 'object', properties: {}, additionalProperties: false },
        }));
        const toolFingerprint = buildToolFingerprint(descriptors);
        const advertised = new Set(descriptors.map(d => d.name));
        let permittedMcpNames = new Set();
        const projectEnabled = ['read', 'glob', 'grep'].some(name => advertised.has(name));

        let permissionCount = 0;
        const onUpdate = p => {
          if (!sid || p?.sessionId !== sid || signal.aborted) return;
          const u = p.update;
          visibility.noteUpdate(u);
          if (u?.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string' && u.content.text) {
            push({ kind: 'text', text: u.content.text });
          } else if (u?.sessionUpdate === 'agent_thought_chunk' && typeof u.content?.text === 'string' && u.content.text) {
            push({ kind: 'reasoning', text: u.content.text });
          } else if (u?.sessionUpdate === 'usage_update') {
            statusTracker.recordUsageUpdate(session.id, u);
          }
        };
        const onPermission = params => {
          if (signal.aborted) return { outcome: 'cancelled' };
          const once = params?.options?.find(o => o.kind === 'allow_once');
          if (
            permissionCount < MAX_PERMISSIONS_PER_TURN &&
            sid &&
            params?.sessionId === sid &&
            isPermittedMcpTitle(params, permittedMcpNames) &&
            once
          ) {
            permissionCount++;
            return { outcome: 'selected', optionId: once.optionId };
          }
          if (typeof params?.toolCall?.title === 'string' && params.toolCall.title.trim()) {
            lastDeniedTool = params.toolCall.title.trim();
          }
          return undefined;
        };

        const existingWarm = warmBindings.get(session.id);
        const canReuseWarm = Boolean(
          existingWarm &&
          !existingWarm.busy &&
          existingWarm.wire?.alive &&
          existingWarm.exe === exe &&
          existingWarm.cwd === projectCwd &&
          existingWarm.toolFingerprint === toolFingerprint
        );

        const makeToolGap = () => createToolGapFn({
          signal,
          advertised: [...advertised],
          attachments: ctx.get?.('attachments'),
          imageTargetFn: ref => adapter.imageRequestTarget(PROVIDER, options.model, ref),
          emitBatch(batch) {
            try { state.releaseWatchdog(); } catch {}
            state.releaseWatchdog = sid && wire ? wire.holdWatchdog(sid) : () => {};
            push({ kind: 'tool-batch', calls: batch });
          },
        });

        if (canReuseWarm) {
          warm = existingWarm;
          warm.busy = true;
          if (warm.idleTimer) { clearTimeout(warm.idleTimer); warm.idleTimer = undefined; }
          wire = warm.wire;
          mcp = warm.mcp;
          sid = warm.sid;
          permittedMcpNames = new Set((mcp?.tools ?? []).map(t => t.name));
          warm.onUpdate = onUpdate;
          warm.onPermission = onPermission;
          if (descriptors.length) {
            state.gap = makeToolGap();
            warm.onInvoke = (name, args, reqSignal) => {
              if (!live() || !args || typeof args !== 'object' || Array.isArray(args) || !advertised.has(name)) {
                return { isError: true, content: [{ type: 'text', text: 'Tool unavailable in this DSH session' }] };
              }
              return state.gap.invoke(name, args, reqSignal);
            };
          }
        } else {
          if (existingWarm) await closeWarm(session.id);
          if (descriptors.length) {
            state.gap = makeToolGap();
          }
        }

        signal.throwIfAborted();
        await verifyFn(exe, expectedSha256, signal);
        signal.throwIfAborted();

        const committed = options.messages.filter(isCommittedRow);
        const latestUserIdx = committed.findLastIndex(isHumanUser);
        const priorRows = latestUserIdx > 0 ? committed.slice(0, latestUserIdx) : [];
        const tailAfterLatestUser = latestUserIdx >= 0 ? committed.slice(latestUserIdx + 1) : [];
        const hasCompletedTail = tailAfterLatestUser.length > 0;

        task = (async () => {
          try {
            if (!warm) {
              const currentInvoke = (name, args, reqSignal) => {
                if (!live() || !args || typeof args !== 'object' || Array.isArray(args) || !advertised.has(name) || !state.gap) {
                  return { isError: true, content: [{ type: 'text', text: 'Tool unavailable in this DSH session' }] };
                }
                return state.gap.invoke(name, args, reqSignal);
              };
              const newWarm = {
                exe,
                wire: null,
                mcp: null,
                sid: null,
                cwd: projectCwd,
                toolFingerprint,
                configOptions: [],
                messageCount: 0,
                historyFingerprint: messagesFingerprint([]),
                busy: true,
                idleTimer: undefined,
                onUpdate,
                onPermission,
                onInvoke: currentInvoke,
              };
              if (descriptors.length) {
                mcp = await openMcpFn({
                  descriptors,
                  signal: lifetime.signal,
                  maxDirectTools: Number.isInteger(config?.maxDirectTools) ? config.maxDirectTools : undefined,
                  logger: ctx.logger,
                  invoke: (name, args, reqSignal) => newWarm.onInvoke(name, args, reqSignal),
                });
                newWarm.mcp = mcp;
                permittedMcpNames = new Set((mcp?.tools ?? []).map(t => t.name));
              }
              signal.throwIfAborted();
              wire = connectFn(exe, projectCwd, {
                onUpdate: p => newWarm.onUpdate?.(p),
                onPermission: params => newWarm.onPermission?.(params),
              });
              newWarm.wire = wire;

              const init = await wire.rpc('initialize', {
                protocolVersion: 1,
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
              }, undefined, signal);
              if (init?.protocolVersion !== 1) throw Error('Antigravity ACP protocol mismatch');
              statusTracker.recordInit(init);
              newWarm.supportsImage = init?.agentCapabilities?.promptCapabilities?.image !== false;
              const resumeCap = init?.agentCapabilities?.sessionCapabilities?.resume ?? init?.agentCapabilities?.sessionCapabilities?.load_session;
              if (!resumeCap) throw Error('Antigravity ACP does not advertise session/resume');

              const savedRecord = hasCompletedTail ? undefined : (accepted.get(session) ?? await bindings.getRecord(session.id));
              const mcpServers = mcp ? [mcp.declaration] : [];
              let configOptions = [];
              let recovered = false;

              if (savedRecord?.acpSessionId && (!savedRecord.cwd || savedRecord.cwd === projectCwd)) {
                sid = savedRecord.acpSessionId;
                try {
                  const resumed = await wire.rpc('session/resume', { sessionId: sid, cwd: projectCwd, mcpServers }, undefined, signal);
                  configOptions = resumed?.configOptions ?? [];
                  newWarm.messageCount = savedRecord.messageCount ?? 0;
                  newWarm.historyFingerprint = savedRecord.historyFingerprint ?? messagesFingerprint([]);
                  newWarm.contextState = savedRecord.contextState;
                } catch (e) {
                  if (e.code !== -32002) throw e;
                  sid = undefined;
                  accepted.delete(session);
                  await bindings.remove(session.id);
                }
              }

              if (!sid) {
                const s = await wire.rpc('session/new', { cwd: projectCwd, mcpServers }, undefined, signal);
                statusTracker.recordSessionCreated(s);
                sid = s?.sessionId;
                configOptions = s?.configOptions ?? [];
                if (typeof sid !== 'string' || !sid) throw Error('Antigravity ACP session missing');
                // Ensure MCP servers are attached if session/new did not bind them; fallback resume is harmless.
                if (mcpServers.length) {
                  try {
                    const r2 = await wire.rpc('session/resume', { sessionId: sid, cwd: projectCwd, mcpServers }, undefined, signal);
                    configOptions = r2?.configOptions ?? configOptions;
                  } catch (e) {
                    if (e.code !== -32002) throw e;
                  }
                }
                recovered = priorRows.length > 0 || hasCompletedTail;
              }

              newWarm.sid = sid;
              newWarm.configOptions = configOptions;
              newWarm.recoveredThisTurn = recovered;
              warm = newWarm;
              warmBindings.set(session.id, warm);
            }

            // Detect history compaction/rewind, completed tool-call tail retry, or external model-switch delta.
            let promptBody = incrementalPrompt;
            let imageSourceMessages = [committed[latestUserIdx]];
            let needRecovery = Boolean(warm.recoveredThisTurn) || hasCompletedTail;
            warm.recoveredThisTurn = false;

            const historyDiverged = warm.messageCount > 0 && (
              committed.length < warm.messageCount ||
              messagesFingerprint(committed.slice(0, warm.messageCount)) !== warm.historyFingerprint
            );

            if (historyDiverged || (hasCompletedTail && warm.messageCount > 0)) {
              needRecovery = true;
              const oldSid = warm.sid;
              if (oldSid && wire?.alive) {
                await wire.rpc('session/close', { sessionId: oldSid }, 5000, signal).catch(() => {});
              }
              const mcpServers = mcp ? [mcp.declaration] : [];
              const s = await wire.rpc('session/new', { cwd: projectCwd, mcpServers }, undefined, signal);
              statusTracker.recordSessionCreated(s);
              const nextSid = s?.sessionId;
              if (typeof nextSid !== 'string' || !nextSid) {
                throw Error('Antigravity ACP session missing');
              }
              sid = nextSid;
              warm.sid = sid;
              warm.messageCount = 0;
              warm.historyFingerprint = messagesFingerprint([]);
              warm.contextState = undefined;
              warm.configOptions = s?.configOptions ?? warm.configOptions;
              if (mcpServers.length) {
                try {
                  const r2 = await wire.rpc('session/resume', { sessionId: sid, cwd: projectCwd, mcpServers }, undefined, signal);
                  warm.configOptions = r2?.configOptions ?? warm.configOptions;
                } catch (e) {
                  if (e.code !== -32002) throw e;
                }
              }
            } else if (!needRecovery && warm.messageCount > 0) {
              const unseenStart = warm.messageCount;
              if (unseenStart < latestUserIdx) {
                const deltaRows = committed.slice(unseenStart, latestUserIdx);
                promptBody = deltaPrompt(deltaRows, incrementalPrompt);
                imageSourceMessages = [...deltaRows, committed[latestUserIdx]];
              }
            }

            if (needRecovery) {
              promptBody = recoveryPrompt(options.messages);
              imageSourceMessages = committed.filter(m => isHumanUser(m) || (hasCompletedTail && roleOf(m) === 'tool'));
              warm.contextState = undefined;
            }

            warm.configOptions = await applyModelSelection(wire.rpc, sid, warm.configOptions, modelConfig(options.model), signal);

            const isFreshForContext = needRecovery || !warm.contextState;
            const explicitSys = [
              options.system,
              'Use only the exposed DSH MCP tools (mcp_dsh_tools_*) for project operations. Never invoke native ACP filesystem or shell tools (they are rejected and will abort the turn).',
              mcp?.deferredCount > 0
                ? `Additional ${mcp.deferredCount} DSH/MCP tools are accessible via mcp_dsh_tools_${SEARCH_TOOL_NAME} and mcp_dsh_tools_${CALL_TOOL_NAME}.`
                : '',
            ].filter(Boolean).join('\n\n');
            const ctxUpdate = buildTurnContextUpdate(options.messages, projectEnabled, explicitSys, warm.contextState, isFreshForContext);
            const prompt = composePrompt(ctxUpdate.systemBlock, promptBody, { isUpdate: ctxUpdate.isUpdate });
            if (Buffer.byteLength(prompt, 'utf8') > MAX_BYTES) {
              const err = Error('Antigravity ACP text exceeds the local 1 MiB limit; compact the session');
              err.code = 'CONTEXT_WINDOW_EXCEEDED';
              throw err;
            }

            const promptParts = await buildAcpPromptParts(prompt, imageSourceMessages, {
              attachments: ctx.get?.('attachments'),
              targetFn: ref => adapter.imageRequestTarget(PROVIDER, options.model, ref),
              signal,
              supportsImage: warm.supportsImage !== false,
            });

            promptStarted = true;
            const r = await wire.prompt({ sessionId: sid, prompt: promptParts }, signal);
            try { state.releaseWatchdog(); } catch {}
            state.releaseWatchdog = () => {};
            const usage = usageFromPrompt(r);
            if (usage) {
              statusTracker.recordTurnUsage(session.id, options.model, usage);
              push({ kind: 'usage', usage });
            }

            terminal = visibility.finish(r.stopReason, projectEnabled);
            if (terminal?.reason?.failure?.code === 'EMPTY_RESPONSE' && lastDeniedTool) {
              terminal = fail(
                `Antigravity ended the turn without a visible answer after native tool "${lastDeniedTool}" was rejected; use DSH MCP tools instead.`,
                'error',
                'EMPTY_RESPONSE'
              );
            }
            turnSucceeded = terminal?.reason?.kind === 'stop' || terminal?.reason?.kind === 'max-tokens';
            if (turnSucceeded) {
              candidates.set(session, {
                turn: state.turn,
                sid,
                cwd: projectCwd,
                contextState: ctxUpdate.nextState,
              });
            }
          } catch (e) {
            try { state.releaseWatchdog(); } catch {}
            state.releaseWatchdog = () => {};
            if (promptStarted) {
              accepted.delete(session);
              candidates.delete(session);
              await bindings.remove(session.id).catch(() => {});
            }
            const isAbort = signal.aborted || e?.kind === 'aborted';
            if (!isAbort) statusTracker.recordError(e);
            terminal = isAbort
              ? fail('Antigravity ACP cancelled', 'aborted', 'ABORTED')
              : fail(e.message, 'error', classifyErrorCode(e));
          } finally {
            done = true;
            wake?.();
            wake = undefined;
            if (signal.aborted) queueMicrotask(() => state.cleanup().catch(() => {}));
          }
        })();

        yield* state.consume();
      } catch (e) {
        await state.cleanup();
        yield signal.aborted && external.aborted
          ? fail('Antigravity ACP cancelled', 'aborted', 'ABORTED')
          : fail(e.message, 'error', classifyErrorCode(e));
      }
    },
  };

  const dispose = () => {
    lifetime.abort();
    if (typeof offEvent === 'function') offEvent();
    if (typeof offDisposed === 'function') offDisposed();
    const closers = [...warmBindings.keys()].map(sessionId => closeWarm(sessionId).catch(() => {}));
    return Promise.all(closers);
  };

  return { adapter, statusTracker, bindings, closeWarm, dispose };
}

function apply(ctx, config) {
  const runtime = createAdapter(ctx, config);
  const { adapter, statusTracker, dispose } = runtime;

  const statusTool = Object.freeze({
    name: 'antigravity_status',
    description: 'Inspect local Antigravity CLI status, subscription tier, capabilities, live context window fill, and session token usage.',
    parameters: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'Force a fresh ACP initialize/session probe instead of using cached metadata.' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      const snap = await statusTracker.probe({
        refresh: Boolean(args?.refresh),
        signal: exec?.signal,
        sessionId: exec?.agent?.session?.id,
      });
      return JSON.stringify(snap, null, 2);
    },
  });
  const releaseStatusTool = ctx.tools.register(statusTool, { when: ({ modelSelection }) => modelSelection?.provider === PROVIDER });
  ctx.effect(() => releaseStatusTool);

  const handleStatusRequest = async (urlStr, signal) => {
    let sessionId;
    let refresh = false;
    try {
      const url = new URL(urlStr || STATUS_ROUTE, 'http://localhost');
      sessionId = url.searchParams.get('sessionId') || undefined;
      refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    } catch {}
    const current = statusTracker.snapshot(sessionId);
    if (refresh || !current.ok) {
      return statusTracker.probe({ refresh, sessionId, signal });
    }
    return current;
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], subCtx => {
      if (typeof subCtx.connection?.fetch?.register === 'function') {
        const releaseFetch = subCtx.connection.fetch.register({
          path: STATUS_ROUTE,
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: async request => {
            const payload = await handleStatusRequest(request.url, request.signal);
            return Response.json(payload, {
              headers: { 'cache-control': 'no-store' },
            });
          },
        });
        if (typeof subCtx.effect === 'function' && typeof releaseFetch === 'function') {
          subCtx.effect(() => releaseFetch);
        }
        return;
      }
      if (typeof subCtx.inject === 'function') {
        subCtx.inject(['webServer'], webCtx => {
          if (!webCtx.webServer || !subCtx.connection) return;
          webCtx.effect(() => webCtx.webServer.register({
            kind: 'exact',
            path: STATUS_ROUTE,
            handler: async (req, res) => {
              if (req.method !== 'GET') {
                res.statusCode = 405;
                res.setHeader('allow', 'GET');
                res.end();
                return;
              }
              if (typeof subCtx.connection.admit === 'function') {
                const admission = subCtx.connection.admit(req);
                if ('rejection' in admission) {
                  res.statusCode = admission.rejection;
                  res.end();
                  return;
                }
                if (admission.peer?.principal?.kind !== 'owner') {
                  res.statusCode = 403;
                  res.end();
                  return;
                }
              } else if (typeof subCtx.connection.requestRejection === 'function') {
                const rejection = subCtx.connection.requestRejection(req);
                if (rejection !== undefined) {
                  res.statusCode = rejection;
                  res.end();
                  return;
                }
              }
              const ac = new AbortController();
              res.once('close', () => { if (!res.writableEnded) ac.abort(); });
              const payload = await handleStatusRequest(req.url, ac.signal);
              if (res.destroyed || res.writableEnded) return;
              res.statusCode = 200;
              res.setHeader('content-type', 'application/json; charset=utf-8');
              res.setHeader('cache-control', 'no-store');
              res.end(JSON.stringify(payload));
            },
          }));
        });
      }
    });
  }

  const release = ctx.llm.registerAdapter([PROVIDER], adapter);
  ctx.effect(() => async () => {
    await dispose();
    release();
  });
}

module.exports = {
  name: 'antigravity-acp',
  inject: ['llm', 'agents', 'sessions', 'tools'],
  apply,
  createAdapter,
  resolveExecutable,
  normalizeSha256,
  verify,
  finishPrompt,
  createTurnVisibility,
  currentPrompt,
  recoveryPrompt,
  compactionPrompt,
  deltaPrompt,
  systemPrompt,
  extractEffectiveContext,
  buildTurnContextUpdate,
  modelConfig,
  composePrompt,
  usageFromPrompt,
  isPermittedMcpTitle,
  createToolFilter,
  computeImageTarget,
  buildAcpPromptParts,
  buildToolFingerprint,
  classifyErrorCode,
  isCommittedRow,
  models,
  info,
};
