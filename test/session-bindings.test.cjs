'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const {
  createSessionBindings,
  defaultStorePath,
  resolveBindingStorePath,
  COMPACT_THRESHOLD,
} = require('../session-bindings.cjs');

test('bindings survive reload, tombstones, and a truncated final line', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-bindings-'));
  const file = path.join(dir, 'bindings.jsonl');
  try {
    const first = createSessionBindings(file);
    await first.set('dsh-1', 'acp-1');
    await fs.appendFile(file, '{"partial"');
    const second = createSessionBindings(file);
    assert.equal(await second.get('dsh-1'), 'acp-1');
    await second.remove('dsh-1');
    assert.equal(await createSessionBindings(file).get('dsh-1'), undefined);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('resolveBindingStorePath checks config.bindingStore, profileContext.dir, then DSH_PROFILE_DIR', () => {
  const prevEnv = process.env.DSH_PROFILE_DIR;
  const profileDir = path.join(os.tmpdir(), 'dsh-profile-ctx');
  const envDir = path.join(os.tmpdir(), 'dsh-profile-env');
  const explicit = path.join(os.tmpdir(), 'explicit-bindings.jsonl');
  const ctx = { get: key => (key === 'profileContext' ? { dir: profileDir } : undefined) };
  try {
    process.env.DSH_PROFILE_DIR = envDir;

    assert.equal(resolveBindingStorePath({ bindingStore: explicit }, ctx), explicit);
    assert.equal(resolveBindingStorePath({ bindingStore: null }, ctx), null);
    assert.equal(resolveBindingStorePath({ bindingStore: undefined }, ctx), undefined);
    assert.equal(
      createSessionBindings(resolveBindingStorePath({ bindingStore: undefined }, ctx)).file,
      undefined
    );

    assert.equal(
      resolveBindingStorePath({}, ctx),
      path.join(profileDir, 'state', 'antigravity-acp-sessions.jsonl')
    );

    const relativeCtx = { get: key => (key === 'profileContext' ? { dir: 'relative/dir' } : undefined) };
    assert.equal(
      resolveBindingStorePath({}, relativeCtx),
      path.join(envDir, 'state', 'antigravity-acp-sessions.jsonl')
    );
    assert.equal(
      resolveBindingStorePath(undefined, undefined),
      defaultStorePath()
    );

    delete process.env.DSH_PROFILE_DIR;
    assert.equal(resolveBindingStorePath({}, undefined), undefined);
  } finally {
    if (prevEnv === undefined) delete process.env.DSH_PROFILE_DIR;
    else process.env.DSH_PROFILE_DIR = prevEnv;
  }
});

test('concurrent load() calls await the same readFile promise without racing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-bindings-race-'));
  const file = path.join(dir, 'bindings.jsonl');
  const origReadFile = fs.readFile;
  try {
    const writer = createSessionBindings(file);
    await writer.set('dsh-a', { acpSessionId: 'acp-a', messageCount: 3 });
    await writer.set('dsh-b', { acpSessionId: 'acp-b', messageCount: 7 });

    let readCalls = 0;
    fs.readFile = async (...args) => {
      if (args[0] === file) {
        readCalls += 1;
        await delay(30);
      }
      return origReadFile.apply(fs, args);
    };

    const reader = createSessionBindings(file);
    const [a, b, recA] = await Promise.all([
      reader.get('dsh-a'),
      reader.get('dsh-b'),
      reader.getRecord('dsh-a'),
    ]);
    assert.equal(readCalls, 1);
    assert.equal(a, 'acp-a');
    assert.equal(b, 'acp-b');
    assert.equal(recA?.messageCount, 3);
  } finally {
    fs.readFile = origReadFile;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('serial queue recovers after an appendFile IO error without poisoning later writes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-bindings-serial-'));
  const file = path.join(dir, 'bindings.jsonl');
  const origAppendFile = fs.appendFile;
  try {
    const store = createSessionBindings(file);
    let failNext = true;
    fs.appendFile = async (...args) => {
      if (args[0] === file && failNext) {
        failNext = false;
        const err = Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      return origAppendFile.apply(fs, args);
    };

    await assert.rejects(() => store.set('dsh-1', 'acp-1'), /EBUSY/);

    await store.set('dsh-2', 'acp-2');
    await store.remove('dsh-1');

    const reloaded = createSessionBindings(file);
    assert.equal(await reloaded.get('dsh-1'), undefined);
    assert.equal(await reloaded.get('dsh-2'), 'acp-2');
  } finally {
    fs.appendFile = origAppendFile;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('compacts JSONL atomically after 200 appends while preserving live bindings', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-bindings-compact-'));
  const file = path.join(dir, 'bindings.jsonl');
  try {
    assert.equal(COMPACT_THRESHOLD, 200);
    const store = createSessionBindings(file);
    await store.set('dsh-deleted', 'acp-old');
    await store.remove('dsh-deleted');
    await store.set('dsh-keep', 'acp-keep');
    for (let i = 0; i < COMPACT_THRESHOLD - 3; i += 1) {
      await store.set('dsh-churn', `acp-churn-${i}`);
    }

    const raw = await fs.readFile(file, 'utf8');
    const lines = raw.split(/\r?\n/).filter(l => l.trim());
    assert.equal(lines.length, 2);

    const files = await fs.readdir(dir);
    assert.deepEqual(files, ['bindings.jsonl']);

    const reloaded = createSessionBindings(file);
    assert.equal(await reloaded.get('dsh-deleted'), undefined);
    assert.equal(await reloaded.get('dsh-keep'), 'acp-keep');
    assert.equal(await reloaded.get('dsh-churn'), `acp-churn-${COMPACT_THRESHOLD - 4}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
