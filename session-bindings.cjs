'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');

const COMPACT_THRESHOLD = 200;

function defaultStorePath() {
  const root = process.env.DSH_PROFILE_DIR;
  if (typeof root !== 'string' || !path.isAbsolute(root)) return undefined;
  return path.join(root, 'state', 'antigravity-acp-sessions.jsonl');
}

function resolveBindingStorePath(config, ctx) {
  if (Object.prototype.hasOwnProperty.call(config ?? {}, 'bindingStore')) {
    return config.bindingStore;
  }
  const profileDir = ctx?.get?.('profileContext')?.dir;
  if (typeof profileDir === 'string' && path.isAbsolute(profileDir)) {
    return path.join(profileDir, 'state', 'antigravity-acp-sessions.jsonl');
  }
  return defaultStorePath();
}

function normalizeRecord(row) {
  if (!row || typeof row !== 'object') return undefined;
  const acpSessionId = row.acpSessionId;
  if (typeof acpSessionId !== 'string' || !acpSessionId) return undefined;
  return {
    acpSessionId,
    ...(typeof row.cwd === 'string' && row.cwd ? { cwd: row.cwd } : {}),
    ...(Number.isSafeInteger(row.messageCount) && row.messageCount >= 0 ? { messageCount: row.messageCount } : {}),
    ...(typeof row.historyFingerprint === 'string' ? { historyFingerprint: row.historyFingerprint } : {}),
    ...(row.contextState && typeof row.contextState === 'object' && !Array.isArray(row.contextState) ? { contextState: row.contextState } : {}),
  };
}

function createSessionBindings(...args) {
  const file = args.length > 0 ? args[0] : defaultStorePath();
  const bindings = new Map();
  let loadPromise = null;
  let serial = Promise.resolve();
  let appendsSinceCompact = 0;

  const load = () => {
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      if (!file) return;
      let text;
      try { text = await fs.readFile(file, 'utf8'); }
      catch (e) {
        if (e.code === 'ENOENT') return;
        loadPromise = null;
        throw e;
      }
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          if (typeof row.dshSessionId === 'string' && row.dshSessionId) {
            if (row.acpSessionId === null) bindings.delete(row.dshSessionId);
            else {
              const record = normalizeRecord(row);
              if (record) bindings.set(row.dshSessionId, record);
            }
          }
        } catch { /* Ignore a partial final append after a crash. */ }
      }
    })();
    return loadPromise;
  };

  const compact = async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const now = new Date().toISOString();
    const lines = [];
    for (const [dshSessionId, record] of bindings.entries()) {
      lines.push(JSON.stringify({ dshSessionId, ...record, at: now }));
    }
    const content = lines.length > 0 ? lines.join('\n') + '\n' : '';
    const tmpFile = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      await fs.writeFile(tmpFile, content, 'utf8');
      await fs.rename(tmpFile, file);
    } catch (err) {
      await fs.unlink(tmpFile).catch(() => {});
      throw err;
    }
    appendsSinceCompact = 0;
  };

  const enqueue = fn => {
    const next = serial.catch(() => {}).then(fn);
    serial = next;
    return next;
  };

  const persistRow = row => enqueue(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, row, 'utf8');
    appendsSinceCompact += 1;
    if (appendsSinceCompact >= COMPACT_THRESHOLD) {
      await compact();
    }
  });

  const getRecord = async dshSessionId => {
    await load();
    return bindings.get(dshSessionId);
  };

  const get = async dshSessionId => {
    const rec = await getRecord(dshSessionId);
    return rec?.acpSessionId;
  };

  const set = async (dshSessionId, value) => {
    const record = typeof value === 'string'
      ? { acpSessionId: value }
      : normalizeRecord(value);
    if (typeof dshSessionId !== 'string' || !dshSessionId || !record) {
      throw Error('Invalid Antigravity session binding');
    }
    await load();
    bindings.set(dshSessionId, record);
    if (!file) return;
    const row = '\n' + JSON.stringify({ dshSessionId, ...record, at: new Date().toISOString() }) + '\n';
    await persistRow(row);
  };

  const remove = async dshSessionId => {
    await load();
    bindings.delete(dshSessionId);
    if (!file) return;
    const row = '\n' + JSON.stringify({ dshSessionId, acpSessionId: null, at: new Date().toISOString() }) + '\n';
    await persistRow(row);
  };

  return { file, get, getRecord, set, remove };
}

module.exports = { createSessionBindings, defaultStorePath, resolveBindingStorePath, COMPACT_THRESHOLD };
