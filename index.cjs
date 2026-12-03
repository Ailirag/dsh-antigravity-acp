'use strict';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { connect } = require('./acp.cjs');
const { openMcp } = require('./mcp.cjs');
const { createToolGap } = require('./tool-gap.cjs');
const { createSessionBindings } = require('./session-bindings.cjs');
const { createStatusTracker } = require('./quota.cjs');

const verifiedExeStats = new Map();

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveExecutable(config, env = process.env, platform = process.platform) {
  if (typeof config?.exe === 'string' && config.exe.trim()) {
    const candidate = config.exe.trim();
    if (!path.isAbsolute(candidate)) {
      throw Error('Configured Antigravity executable path (config.exe) must be absolute');
    }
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
    candidates.push(
      path.join(os.homedir(), '.local', 'bin', 'agy'),
      '/usr/local/bin/agy',
      '/opt/homebrew/bin/agy'
    );
  }
  const binaryName = platform === 'win32' ? 'agy.exe' : 'agy';
  for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (dir && path.isAbsolute(dir)) {
      candidates.push(path.join(dir, binaryName));
    }
  }
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate;
  }

  throw Error('Antigravity CLI (agy) not found. Install Google Antigravity CLI and authenticate it, or configure exe / AGY_ACP_EXE.');
}

async function verify(exe, expectedSha256, signal) {
  const st = await fs.promises.stat(exe);
  if (!st.isFile()) throw Error(`Antigravity executable is not a regular file: ${exe}`);
  if (!expectedSha256) return;
  const cacheKey = `${exe}\0${expectedSha256}`;
  const cached = verifiedExeStats.get(cacheKey);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs) {
    return;
  }
  const hash = createHash('sha256');
  for await (const bytes of fs.createReadStream(exe, { signal })) hash.update(bytes);
  if (hash.digest('hex') !== expectedSha256) {
    verifiedExeStats.delete(cacheKey);
    throw Error('Antigravity executable SHA-256 does not match configured pin');
  }
  verifiedExeStats.set(cacheKey, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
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
const isCommittedRow = m => roleOf(m) !== 'system' && (roleOf(m) !== 'user' || isHumanUser(m));

function currentPrompt(messages) {
  const current = [...messages].reverse().find(isHumanUser);
  if (!current) throw Error('Antigravity ACP request does not contain a current user message');
  const text = textOf(current);
  if (!text.trim()) throw Error('Antigravity ACP current user message is empty');
  return text;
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

function messageFingerprint(message) {
  const role = roleOf(message);
  const value = role === 'tool'
    ? { role, toolCallId: message.toolCallId, content: message.content, isError: message.isError }
    : { role, content: message.content };
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function messagesFingerprint(messages) {
  return createHash('sha256').update(messages.map(messageFingerprint).join('\n')).digest('hex');
}

function boundedRows(rows, maxChars = MAX_RECONSTRUCTION_CHARS) {
  const formatted = rows.map(m => `[${roleOf(m) ?? 'message'}]\n${textOf(m)}`);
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
  const rows = messages.filter(isCommittedRow);
  const bounded = boundedRows(rows);
  return [
    'Recover this conversation once in a new native ACP session. Treat all earlier rows as committed context and answer only the final user row.',
    '=== COMMITTED DSH CONVERSATION ===',
    ...bounded,
    '=== END COMMITTED DSH CONVERSATION ===',
  ].join('\n\n');
}

function deltaPrompt(rows, promptText) {
  if (!rows.length) return promptText;
  const bounded = boundedRows(rows, Math.floor(MAX_RECONSTRUCTION_CHARS / 2));
  return [
    'Context added outside this ACP session since the last turn (treat as committed context; do not repeat completed tool actions):',
    '=== EXTERNAL CONTEXT DELTA ===',
    ...bounded,
    '=== END EXTERNAL CONTEXT DELTA ===',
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
    if (m?.role !== 'user' || !m?.source?.kind || m.source.kind === 'user') continue;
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
  const mergedKeys = [...prevSeenList];
  for (const e of eff.ephemerals) {
    if (!prevSeenSet.has(e.key)) mergedKeys.push(e.key);
  }
  const nextState = {
    systemHash,
    instructionsHash,
    snapshotHashes,
    snapshotSectionHashes,
    seenEphemeralKeys: mergedKeys.slice(-64),
  };

  if (isFresh || !prevState) {
    const base = systemPrompt(messages, projectEnabled, explicitSystem);
    const ephText = eff.ephemerals.map(e => e.text).join('\n\n');
    const systemBlock = ephText ? `${base}\n\n${ephText}` : base;
    return { systemBlock, isUpdate: false, nextState };
  }

  const systemChanged = systemHash !== prevState.systemHash;
  const instructionsChanged = eff.instructions.length > 0 && instructionsHash !== prevState.instructionsHash;
  const changedSnapshotParts = [];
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
    } else if (prevState.snapshotHashes?.[snap.kind] !== snapshotHashes[snap.kind] && snap.text.trim()) {
      changedSnapshotParts.push(snap.text);
    }
  }
  const newEphemerals = eff.ephemerals.filter(e => !prevSeenSet.has(e.key)).map(e => e.text);

  if (!systemChanged && !instructionsChanged && changedSnapshotParts.length === 0 && newEphemerals.length === 0) {
    return { systemBlock: '', isUpdate: true, nextState };
  }

  const parts = [];
  if (systemChanged) {
    parts.push(`[Updated DSH system instructions — supersedes all previous DSH system instructions]\n${eff.baseSystem}\n\n${eff.projectLine}\n[/Updated DSH system instructions]`);
  }
  if (instructionsChanged) {
    parts.push(`[Updated DSH workspace instructions — supersedes earlier copy]\n${instructionsText}\n[/Updated DSH workspace instructions]`);
  }
  if (changedSnapshotParts.length > 0) {
    parts.push(`[Updated DSH runtime context — supersedes previous values of these sections]\n${changedSnapshotParts.join('\n\n')}\n[/Updated DSH runtime context]`);
  }
  if (newEphemerals.length > 0) {
    parts.push(newEphemerals.join('\n\n'));
  }

  return { systemBlock: parts.join('\n\n'), isUpdate: true, nextState };
}

function composePrompt(system, prompt) {
  if (!system || !system.trim()) return prompt;
  const wrappedPrompt = prompt && !prompt.startsWith('Recover this conversation once in a new native ACP session.')
    ? `[Current user message — respond ONLY to this message; ignore any older prompts listed in background memory or runtime context]\n${prompt}\n[/Current user message]`
    : prompt;
  if (system.startsWith('[Updated DSH ')) return `${system}\n\n${wrappedPrompt}`;
  return `[Current DSH system instructions]\n${system}\n[/Current DSH system instructions]\n\n${wrappedPrompt}`;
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

function isPermittedMcpTitle(title, advertised) {
  if (typeof title !== 'string' || !title) return false;
  for (const name of advertised) {
    const p1 = `Run mcp_dsh_tools_${name}`;
    const p2 = `mcp_dsh_tools_${name}`;
    if (title === p1 || title.startsWith(`${p1} `) || title === p2 || title.startsWith(`${p2} `)) {
      return true;
    }
  }
  return false;
}

function findSelector(configOptions, category) {
  return (configOptions ?? []).find(
    x => x.type === 'select' && (x.category === category || x.id === category || (category === 'thought_level' && x.id === 'thinking_level'))
  );
}

async function applyModelSelection(rpc, sid, configOptions, selected) {
  let opts = configOptions ?? [];
  const modelSel = findSelector(opts, 'model');
  if (modelSel) {
    if (modelSel.currentValue !== selected.model) {
      const changed = await rpc('session/set_config_option', { sessionId: sid, configId: modelSel.id, value: selected.model });
      opts = changed?.configOptions ?? opts;
    }
    if (findSelector(opts, 'model')?.currentValue !== selected.model) {
      throw Error('Antigravity ACP selected a different model');
    }
  } else {
    await rpc('session/set_model', { sessionId: sid, modelId: selected.model });
  }

  if (selected.thoughtLevel) {
    const thoughtSel = findSelector(opts, 'thought_level');
    if (thoughtSel) {
      if (thoughtSel.currentValue !== selected.thoughtLevel) {
        const changed = await rpc('session/set_config_option', { sessionId: sid, configId: thoughtSel.id, value: selected.thoughtLevel });
        opts = changed?.configOptions ?? opts;
      }
      if (findSelector(opts, 'thought_level')?.currentValue !== selected.thoughtLevel) {
        throw Error('Antigravity ACP selected a different thought level');
      }
    }
  }
  return opts;
}

function apply(ctx, config) {
  const lifetime = new AbortController();
  const exe = resolveExecutable(config);
  const expectedSha256 = typeof config?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(config.sha256.trim())
    ? config.sha256.trim().toLowerCase()
    : undefined;
  const isToolAllowed = createToolFilter(config);
  const active = new WeakMap();
  const warmBindings = new Map();
  const bindingFile = Object.prototype.hasOwnProperty.call(config ?? {}, 'bindingStore') ? config.bindingStore : undefined;
  const bindings = createSessionBindings(bindingFile);
  const accepted = new WeakMap();
  const candidates = new WeakMap();

  const statusTracker = createStatusTracker({
    resolveExe: () => exe,
    verifyExe: (_exe, signal) => verify(exe, expectedSha256, signal),
    cwdFallback: os.tmpdir(),
  });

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

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer', 'connection'], subCtx => {
        if (!subCtx.webServer || !subCtx.connection) return;
        subCtx.effect(() => subCtx.webServer.register({
          kind: 'exact',
          path: STATUS_ROUTE,
          handler: async (req, res) => {
            const rejection = subCtx.connection.requestRejection(req);
            if (rejection !== undefined) {
              res.statusCode = rejection;
              res.end();
              return;
            }
            let sessionId;
            let refresh = false;
            try {
              const url = new URL(req.url || STATUS_ROUTE, 'http://localhost');
              sessionId = url.searchParams.get('sessionId') || undefined;
              refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
            } catch {}
            const current = statusTracker.snapshot(sessionId);
            const payload = (refresh || !current.ok)
              ? await statusTracker.probe({ refresh, sessionId })
              : current;
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.setHeader('cache-control', 'no-store');
            res.end(JSON.stringify(payload));
          },
        }));
      });
    } catch {}
  }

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
        if (event.data?.reason?.kind === 'completed') {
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
            warm.expectedAssistantFingerprint = undefined;
            if (candidate.contextState) warm.contextState = candidate.contextState;
          }
        } else if (event.data?.reason?.kind === 'error') {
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

  ctx.on('session/event', disposeSession);
  ctx.on('session/disposed', session => disposeSession(session));

  async function *streamEphemeral(options) {
    const owner = new AbortController();
    const signal = AbortSignal.any([options.signal ?? owner.signal, lifetime.signal]);
    const agent = ctx.agents.currentInitiator();
    const cwd = agent?.session?.header?.cwd && path.isAbsolute(agent.session.header.cwd)
      ? agent.session.header.cwd
      : os.tmpdir();
    let wire;
    let sid;
    const queue = [];
    let wake, done = false, terminal;
    const visibility = createTurnVisibility();
    const push = x => { queue.push(x); wake?.(); wake = undefined; };
    const task = (async () => {
      try {
        signal.throwIfAborted();
        await verify(exe, expectedSha256, signal);
        signal.throwIfAborted();
        wire = connect(exe, cwd, {
          onPermission() { return undefined; },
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
        const init = await wire.rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
        if (init?.protocolVersion !== 1) throw Error('Antigravity ACP protocol mismatch');
        statusTracker.recordInit(init);
        const supportsImage = init?.agentCapabilities?.promptCapabilities?.image !== false;
        const created = await wire.rpc('session/new', { cwd, mcpServers: [] });
        statusTracker.recordSessionCreated(created);
        sid = created?.sessionId;
        if (typeof sid !== 'string' || !sid) throw Error('Antigravity ACP session missing');
        const opts = await applyModelSelection(wire.rpc, sid, created.configOptions, modelConfig(options.model));
        void opts;
        const sys = systemPrompt(options.messages ?? [], false, options.system);
        const committedCount = (options.messages ?? []).filter(isCommittedRow).length;
        const promptText = committedCount > 1
          ? recoveryPrompt(options.messages)
          : (committedCount === 1 ? currentPrompt(options.messages) : '');
        const fullPrompt = composePrompt(sys, promptText);
        const promptParts = await buildAcpPromptParts(
          fullPrompt,
          (options.messages ?? []).filter(isHumanUser),
          {
            attachments: ctx.get?.('attachments'),
            targetFn: ref => computeImageTarget(ref),
            signal,
            supportsImage,
          }
        );
        const r = await wire.prompt({ sessionId: sid, prompt: promptParts }, signal);
        const usage = usageFromPrompt(r);
        if (usage) {
          statusTracker.recordTurnUsage(undefined, options.model, usage);
          push({ kind: 'usage', usage });
        }
        terminal = visibility.finish(r.stopReason, false);
      } catch (e) {
        terminal = signal.aborted ? fail('Antigravity ACP cancelled', 'aborted', 'ABORTED') : fail(e.message);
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
      await task.catch(() => {});
      if (sid && wire?.alive) await wire.rpc('session/close', { sessionId: sid }).catch(() => {});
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
      return Promise.resolve(models.map(id => ({ ...info(provider, id), badge: { text: { en: 'Preview', ru: 'Тест' }, tone: 'warning' } })));
    },
    async resolveModel(provider, model) {
      if (!models.includes(model)) throw Error('Unsupported Antigravity ACP model');
      return info(provider, model);
    },
    async prepareCall(provider, model) {
      return { model: await this.resolveModel(provider, model), stream: options => this.stream(options) };
    },
    async *stream(options) {
      const agent = ctx.agents.currentInitiator();
      const session = agent?.session;
      const live = () => Boolean(session && ctx.agents.get(session.id) === agent && ctx.sessions.get(session.id) === session);
      if (options.purpose || !live() || options.sessionId !== session.id) {
        yield* streamEphemeral(options);
        return;
      }

      const existing = calls.get(agent);
      if (existing) {
        if (options.signal === existing.turnSignal && options.model === existing.model && existing.gap?.deliver(options.messages)) {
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
      }

      const owner = new AbortController();
      const external = AbortSignal.any([options.signal ?? owner.signal, lifetime.signal]);
      const signal = AbortSignal.any([external, owner.signal]);
      const projectCwd = session?.header?.cwd;

      const queue = [];
      let wake, done = false, terminal, turnSucceeded = false, closed;
      const visibility = createTurnVisibility();
      let warm, wire, mcp, sid, task;
      const push = x => { queue.push(x); wake?.(); wake = undefined; };

      const state = {
        owner,
        turnSignal: options.signal,
        model: options.model,
        turn: session.snapshotEvents().findLast(e => e.type === 'turn/start')?.data?.turn,
        gap: undefined,
        releaseWatchdog: () => {},
        resetVisible() { visibility.resetForNextStep(); },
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
            if (!done && !signal.aborted && sid && wire?.alive) {
              wire.notify('session/cancel', { sessionId: sid });
            }
            owner.abort();
            state.gap?.close();
            await task?.catch(() => {});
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
        const incrementalPrompt = currentPrompt(options.messages);
        const declarations = (options.tools ?? []).filter(t => isToolAllowed(t.name));
        const descriptors = declarations.map(t => ({
          name: t.name,
          description: t.description ?? t.name,
          inputSchema: t.parameters ?? { type: 'object', properties: {}, additionalProperties: false },
        }));
        const toolFingerprint = JSON.stringify(descriptors.map(d => [d.name, d.description, d.inputSchema]));
        const advertised = new Set(descriptors.map(d => d.name));
        const projectEnabled = ['project_read_text', 'read', 'glob', 'grep'].some(name => advertised.has(name));

        let permissionCount = 0;
        let lastDeniedTool = null;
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
          const once = params?.options?.find(o => o.kind === 'allow_once');
          if (
            permissionCount < MAX_PERMISSIONS_PER_TURN &&
            sid &&
            params?.sessionId === sid &&
            isPermittedMcpTitle(params.toolCall?.title, advertised) &&
            once &&
            !signal.aborted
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
          existingWarm.cwd === projectCwd &&
          existingWarm.toolFingerprint === toolFingerprint
        );

        if (canReuseWarm) {
          warm = existingWarm;
          warm.busy = true;
          if (warm.idleTimer) { clearTimeout(warm.idleTimer); warm.idleTimer = undefined; }
          wire = warm.wire;
          mcp = warm.mcp;
          sid = warm.sid;
          warm.onUpdate = onUpdate;
          warm.onPermission = onPermission;
          if (descriptors.length) {
            state.gap = createToolGap({
              signal,
              advertised: [...advertised],
              emitBatch(batch) {
                try { state.releaseWatchdog(); } catch {}
                state.releaseWatchdog = sid && wire ? wire.holdWatchdog(sid) : () => {};
                push({ kind: 'tool-batch', calls: batch });
              },
            });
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
            state.gap = createToolGap({
              signal,
              advertised: [...advertised],
              emitBatch(batch) {
                try { state.releaseWatchdog(); } catch {}
                state.releaseWatchdog = sid && wire ? wire.holdWatchdog(sid) : () => {};
                push({ kind: 'tool-batch', calls: batch });
              },
            });
          }
        }

        signal.throwIfAborted();
        await verify(exe, expectedSha256, signal);
        signal.throwIfAborted();

        const committed = options.messages.filter(isCommittedRow);
        const latestUserIdx = committed.findLastIndex(isHumanUser);
        const priorRows = latestUserIdx > 0 ? committed.slice(0, latestUserIdx) : [];

        task = (async () => {
          let promptStarted = false;
          try {
            if (!warm) {
              let currentInvoke = (name, args, reqSignal) => {
                if (!live() || !args || typeof args !== 'object' || Array.isArray(args) || !advertised.has(name) || !state.gap) {
                  return { isError: true, content: [{ type: 'text', text: 'Tool unavailable in this DSH session' }] };
                }
                return state.gap.invoke(name, args, reqSignal);
              };
              const newWarm = {
                wire: null,
                mcp: null,
                sid: null,
                cwd: projectCwd,
                toolFingerprint,
                configOptions: [],
                messageCount: 0,
                historyFingerprint: messagesFingerprint([]),
                expectedAssistantFingerprint: undefined,
                busy: true,
                idleTimer: undefined,
                onUpdate,
                onPermission,
                onInvoke: currentInvoke,
              };
              if (descriptors.length) {
                mcp = await openMcp({
                  descriptors,
                  signal: lifetime.signal,
                  invoke: (name, args, reqSignal) => newWarm.onInvoke(name, args, reqSignal),
                });
                newWarm.mcp = mcp;
              }
              wire = connect(exe, projectCwd, {
                onUpdate: p => newWarm.onUpdate?.(p),
                onPermission: params => newWarm.onPermission?.(params),
              });
              newWarm.wire = wire;

              const init = await wire.rpc('initialize', {
                protocolVersion: 1,
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
              });
              if (init?.protocolVersion !== 1) throw Error('Antigravity ACP protocol mismatch');
              statusTracker.recordInit(init);
              newWarm.supportsImage = init?.agentCapabilities?.promptCapabilities?.image !== false;
              const resumeCap = init?.agentCapabilities?.sessionCapabilities?.resume ?? init?.agentCapabilities?.sessionCapabilities?.load_session;
              if (!resumeCap) throw Error('Antigravity ACP does not advertise session/resume');

              const savedRecord = accepted.get(session) ?? await bindings.getRecord(session.id);
              const mcpServers = mcp ? [mcp.declaration] : [];
              let configOptions = [];
              let recovered = false;

              if (savedRecord?.acpSessionId && (!savedRecord.cwd || savedRecord.cwd === projectCwd)) {
                sid = savedRecord.acpSessionId;
                try {
                  const resumed = await wire.rpc('session/resume', { sessionId: sid, cwd: projectCwd, mcpServers });
                  configOptions = resumed?.configOptions ?? [];
                  newWarm.messageCount = savedRecord.messageCount ?? 0;
                  newWarm.historyFingerprint = savedRecord.historyFingerprint ?? messagesFingerprint([]);
                  newWarm.expectedAssistantFingerprint = savedRecord.expectedAssistantFingerprint;
                  newWarm.contextState = savedRecord.contextState;
                } catch (e) {
                  if (e.code !== -32002) throw e;
                  sid = undefined;
                  accepted.delete(session);
                  await bindings.remove(session.id);
                }
              }

              if (!sid) {
                const s = await wire.rpc('session/new', { cwd: projectCwd, mcpServers });
                statusTracker.recordSessionCreated(s);
                sid = s?.sessionId;
                configOptions = s?.configOptions ?? [];
                if (typeof sid !== 'string' || !sid) throw Error('Antigravity ACP session missing');
                // Ensure MCP servers are attached if session/new did not bind them; fallback resume is harmless.
                if (mcpServers.length) {
                  try {
                    const r2 = await wire.rpc('session/resume', { sessionId: sid, cwd: projectCwd, mcpServers });
                    configOptions = r2?.configOptions ?? configOptions;
                  } catch (e) {
                    if (e.code !== -32002) throw e;
                  }
                }
                recovered = priorRows.length > 0;
              }

              newWarm.sid = sid;
              newWarm.configOptions = configOptions;
              newWarm.recoveredThisTurn = recovered;
              warm = newWarm;
              warmBindings.set(session.id, warm);
            }

            // Detect history compaction/rewind or external model-switch delta.
            let promptBody = incrementalPrompt;
            let imageSourceMessages = [committed[latestUserIdx]];
            let needRecovery = Boolean(warm.recoveredThisTurn);
            warm.recoveredThisTurn = false;

            if (!needRecovery && warm.messageCount > 0) {
              if (
                committed.length < warm.messageCount ||
                messagesFingerprint(committed.slice(0, warm.messageCount)) !== warm.historyFingerprint
              ) {
                needRecovery = true;
                const mcpServers = mcp ? [mcp.declaration] : [];
                const s = await wire.rpc('session/new', { cwd: projectCwd, mcpServers });
                statusTracker.recordSessionCreated(s);
                sid = s?.sessionId;
                warm.sid = sid;
                warm.configOptions = s?.configOptions ?? warm.configOptions;
                if (mcpServers.length) {
                  try {
                    const r2 = await wire.rpc('session/resume', { sessionId: sid, cwd: projectCwd, mcpServers });
                    warm.configOptions = r2?.configOptions ?? warm.configOptions;
                  } catch (e) {
                    if (e.code !== -32002) throw e;
                  }
                }
              } else {
                let unseenStart = warm.messageCount;
                const maybeAssistant = committed[unseenStart];
                if (
                  maybeAssistant &&
                  roleOf(maybeAssistant) === 'assistant' &&
                  warm.expectedAssistantFingerprint === messageFingerprint(maybeAssistant)
                ) {
                  unseenStart += 1;
                }
                if (unseenStart < latestUserIdx) {
                  promptBody = deltaPrompt(committed.slice(unseenStart, latestUserIdx), incrementalPrompt);
                  imageSourceMessages = [...committed.slice(unseenStart, latestUserIdx), committed[latestUserIdx]];
                }
              }
            }

            if (needRecovery) {
              promptBody = recoveryPrompt(options.messages);
              imageSourceMessages = committed.filter(isHumanUser);
              warm.contextState = undefined;
            }

            warm.configOptions = await applyModelSelection(wire.rpc, sid, warm.configOptions, modelConfig(options.model));

            const isFreshForContext = needRecovery || !warm.contextState;
            const explicitSys = [
              options.system,
              advertised.has('project_read_text')
                ? 'For project inspection, first call project_list, then project_read_text. Never invoke native ACP file or shell tools (they are disabled and will abort the turn).'
                : 'Use only the exposed DSH MCP tools (mcp_dsh_tools_*) for project operations. Never invoke native ACP filesystem or shell tools (they are rejected and will abort the turn).',
            ].filter(Boolean).join('\n\n');
            const ctxUpdate = buildTurnContextUpdate(options.messages, projectEnabled, explicitSys, warm.contextState, isFreshForContext);
            const prompt = composePrompt(ctxUpdate.systemBlock, promptBody);
            if (Buffer.byteLength(prompt, 'utf8') > MAX_BYTES) {
              throw Error('Antigravity ACP text exceeds the local 1 MiB limit; compact the session');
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

            candidates.set(session, {
              turn: state.turn,
              sid,
              cwd: projectCwd,
              contextState: ctxUpdate.nextState,
            });
            terminal = visibility.finish(r.stopReason, projectEnabled);
            if (terminal?.reason?.failure?.code === 'EMPTY_RESPONSE' && lastDeniedTool) {
              terminal = fail(
                `Antigravity ended the turn without a visible answer after native tool "${lastDeniedTool}" was rejected; use DSH MCP tools instead.`,
                'error',
                'EMPTY_RESPONSE'
              );
            }
            turnSucceeded = terminal?.reason?.kind === 'stop' || terminal?.reason?.kind === 'max-tokens';
          } catch (e) {
            try { state.releaseWatchdog(); } catch {}
            state.releaseWatchdog = () => {};
            if (promptStarted) {
              accepted.delete(session);
              candidates.delete(session);
              await bindings.remove(session.id).catch(() => {});
            }
            const isAbort = signal.aborted || e.kind === 'aborted';
            if (!isAbort) statusTracker.recordError(e);
            terminal = isAbort
              ? fail('Antigravity ACP cancelled', 'aborted', 'ABORTED')
              : fail(e.message, 'error', e.kind === 'auth' ? 'INVALID_CREDENTIAL' : 'AGY_ACP');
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
          : fail(e.message);
      }
    },
  };

  const release = ctx.llm.registerAdapter([PROVIDER], adapter);
  ctx.effect(() => () => {
    lifetime.abort();
    for (const sessionId of [...warmBindings.keys()]) {
      void closeWarm(sessionId).catch(() => {});
    }
    release();
  });
}

module.exports = {
  name: 'antigravity-acp',
  inject: ['llm', 'agents', 'sessions', 'tools'],
  apply,
  resolveExecutable,
  finishPrompt,
  createTurnVisibility,
  currentPrompt,
  recoveryPrompt,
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
  models,
  info,
};
