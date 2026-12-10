'use strict';

const os = require('node:os');
const { connect, redact } = require('./acp.cjs');

const CACHE_MS = 60_000;
const ERROR_CACHE_MS = 30_000;
const MAX_SESSIONS = 64;

function intOrZero(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;
}

function emptyUsage() {
  return {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };
}

function addUsage(target, usage) {
  if (!usage || typeof usage !== 'object') return;
  target.turns += 1;
  target.inputTokens += intOrZero(usage.inputTokens);
  target.outputTokens += intOrZero(usage.outputTokens);
  target.cacheReadTokens += intOrZero(usage.cacheReadTokens);
  target.cacheWriteTokens += intOrZero(usage.cacheWriteTokens);
  target.reasoningTokens += intOrZero(usage.reasoningTokens);
  target.totalTokens += intOrZero(usage.totalTokens);
}

/**
 * Tracks native ACP metadata (CLI version, Antigravity subscription tier,
 * prompt capabilities, live context window fill, and session/total token usage).
 */
function createStatusTracker({ resolveExe, verifyExe, cwdFallback, connect: connectFn, now: nowFn } = {}) {
  const openWire = typeof connectFn === 'function' ? connectFn : connect;
  const getNow = typeof nowFn === 'function' ? nowFn : Date.now;
  let cliVersion = null;
  let tier = null;
  let promptCapabilities = null;
  let availableModelCount = null;
  let lastError = null;
  let lastProbeAt = 0;
  let updatedAt = 0;
  let pendingProbe = null;

  const sessions = new Map();
  const totals = emptyUsage();

  function touchSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    let entry = sessions.get(sessionId);
    if (entry) {
      // Refresh LRU order
      sessions.delete(sessionId);
      sessions.set(sessionId, entry);
      return entry;
    }
    entry = {
      contextUsed: null,
      contextSize: null,
      contextPercent: null,
      model: null,
      updatedAt: 0,
      ...emptyUsage(),
    };
    sessions.set(sessionId, entry);
    while (sessions.size > MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      sessions.delete(oldestKey);
    }
    return entry;
  }

  function recordInit(init) {
    if (!init || typeof init !== 'object') return;
    const ver = init.agentInfo?.version;
    if (typeof ver === 'string' && ver.trim()) cliVersion = ver.trim();
    const caps = init.agentCapabilities?.promptCapabilities;
    if (caps && typeof caps === 'object') {
      promptCapabilities = {
        image: Boolean(caps.image),
        audio: Boolean(caps.audio),
        embeddedContext: Boolean(caps.embeddedContext),
      };
    }
    lastError = null;
    updatedAt = getNow();
  }

  function recordSessionCreated(created) {
    if (!created || typeof created !== 'object') return;
    const rawTier = created._meta?.antigravity?.tier;
    if (rawTier && typeof rawTier === 'object') {
      const name = typeof rawTier.name === 'string' && rawTier.name.trim() ? rawTier.name.trim() : null;
      const id = typeof rawTier.id === 'string' && rawTier.id.trim() ? rawTier.id.trim() : null;
      if (name || id) tier = { name, id };
    }
    const avail = created.models?.availableModels;
    if (Array.isArray(avail)) {
      availableModelCount = avail.length;
    }
    lastError = null;
    updatedAt = getNow();
  }

  function recordUsageUpdate(sessionId, update) {
    if (update?.sessionUpdate !== 'usage_update') return;
    const used = update.used;
    const size = update.size;
    if (!Number.isFinite(used) || !Number.isFinite(size) || size <= 0 || used < 0) return;
    const entry = touchSession(sessionId);
    if (!entry) return;
    entry.contextUsed = used;
    entry.contextSize = size;
    entry.contextPercent = Math.min(100, Math.round((used / size) * 1000) / 10);
    entry.updatedAt = getNow();
    updatedAt = getNow();
  }

  function recordTurnUsage(sessionId, model, usage) {
    if (!usage || typeof usage !== 'object') return;
    addUsage(totals, usage);
    const entry = touchSession(sessionId);
    if (entry) {
      addUsage(entry, usage);
      if (typeof model === 'string' && model) entry.model = model;
      entry.updatedAt = getNow();
    }
    updatedAt = getNow();
  }

  function recordError(err) {
    const raw = err instanceof Error ? err.message : String(err ?? 'Unknown ACP error');
    lastError = redact(raw).slice(0, 300) || 'ACP status check failed';
  }

  function snapshot(sessionId) {
    const entry = typeof sessionId === 'string' && sessionId ? sessions.get(sessionId) : null;
    const context = entry && entry.contextSize !== null
      ? {
          used: entry.contextUsed,
          size: entry.contextSize,
          percent: entry.contextPercent,
        }
      : null;
    const sessionUsage = entry
      ? {
          turns: entry.turns,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          cacheReadTokens: entry.cacheReadTokens,
          cacheWriteTokens: entry.cacheWriteTokens,
          reasoningTokens: entry.reasoningTokens,
          totalTokens: entry.totalTokens,
          model: entry.model,
        }
      : null;

    return {
      ok: Boolean(tier || cliVersion),
      cliVersion,
      tier,
      promptCapabilities,
      availableModelCount,
      context,
      sessionUsage,
      totals: { ...totals },
      quotaBucketsAvailable: false,
      updatedAt,
      lastProbeAt,
      error: lastError,
    };
  }

  async function probe({ refresh = false, signal, sessionId } = {}) {
    const now = getNow();
    if (!refresh && (tier || cliVersion) && now - updatedAt < CACHE_MS) {
      return snapshot(sessionId);
    }
    if (!refresh && lastError && lastProbeAt > 0 && now - lastProbeAt < ERROR_CACHE_MS) {
      return {
        ...snapshot(sessionId),
        ok: false,
        reason: lastError,
      };
    }
    if (pendingProbe) {
      const result = await pendingProbe;
      if (!result.ok && result.reason) {
        return { ...snapshot(sessionId), ok: false, reason: result.reason };
      }
      return snapshot(sessionId);
    }

    pendingProbe = (async () => {
      let wire;
      let sid;
      try {
        if (typeof resolveExe !== 'function') {
          throw Error('Antigravity executable resolver is not configured');
        }
        const exe = await resolveExe();
        if (typeof verifyExe === 'function') {
          await verifyExe(exe, signal);
        }
        if (signal?.aborted) {
          const err = Error('Antigravity ACP probe cancelled');
          err.kind = 'aborted';
          throw err;
        }
        const cwd = cwdFallback || os.tmpdir();
        wire = openWire(exe, cwd, {
          onPermission() { return undefined; },
        });
        const init = await wire.rpc('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        }, undefined, signal);
        if (init?.protocolVersion !== 1) throw Error('Antigravity ACP protocol mismatch');
        recordInit(init);
        const created = await wire.rpc('session/new', { cwd, mcpServers: [] }, undefined, signal);
        sid = created?.sessionId;
        recordSessionCreated(created);
        lastProbeAt = getNow();
        return snapshot(sessionId);
      } catch (err) {
        if (err?.kind === 'aborted' || signal?.aborted) {
          const raw = err instanceof Error ? err.message : String(err ?? 'ACP status check cancelled');
          const reason = redact(raw).slice(0, 300) || 'ACP status check cancelled';
          return {
            ...snapshot(sessionId),
            ok: false,
            reason,
          };
        }
        recordError(err);
        lastProbeAt = getNow();
        return {
          ...snapshot(sessionId),
          ok: false,
          reason: lastError,
        };
      } finally {
        if (sid && wire?.alive && !signal?.aborted) {
          await wire.rpc('session/close', { sessionId: sid }, 2000).catch(() => {});
        }
        await wire?.close().catch(() => {});
      }
    })();

    try {
      return await pendingProbe;
    } finally {
      pendingProbe = null;
    }
  }

  return {
    recordInit,
    recordSessionCreated,
    recordUsageUpdate,
    recordTurnUsage,
    recordError,
    snapshot,
    probe,
  };
}

module.exports = { createStatusTracker, CACHE_MS, ERROR_CACHE_MS };
