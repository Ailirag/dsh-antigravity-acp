'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');

function defaultStorePath() {
  const root = process.env.DSH_PROFILE_DIR;
  if (typeof root !== 'string' || !path.isAbsolute(root)) return undefined;
  return path.join(root, 'state', 'antigravity-acp-sessions.jsonl');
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
    ...(typeof row.expectedAssistantFingerprint === 'string' ? { expectedAssistantFingerprint: row.expectedAssistantFingerprint } : {}),
    ...(row.contextState && typeof row.contextState === 'object' && !Array.isArray(row.contextState) ? { contextState: row.contextState } : {}),
  };
}

function createSessionBindings(file = defaultStorePath()) {
  const bindings = new Map();
  let loaded = false;
  let serial = Promise.resolve();

  const load = async () => {
    if (loaded) return;
    loaded = true;
    if (!file) return;
    let text;
    try { text = await fs.readFile(file, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return; throw e; }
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
  };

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
    serial = serial.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.appendFile(file, row, 'utf8');
    });
    await serial;
  };

  const remove = async dshSessionId => {
    await load();
    bindings.delete(dshSessionId);
    if (!file) return;
    const row = '\n' + JSON.stringify({ dshSessionId, acpSessionId: null, at: new Date().toISOString() }) + '\n';
    serial = serial.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.appendFile(file, row, 'utf8');
    });
    await serial;
  };

  return { file, get, getRecord, set, remove };
}

module.exports = { createSessionBindings, defaultStorePath };
