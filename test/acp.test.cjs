'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { connect, redact, resolvePermissionOutcome } = require('../acp.cjs');
const { createStatusTracker, ERROR_CACHE_MS } = require('../quota.cjs');

test('redacts tokens and API keys from stderr', () => {
  const out = redact('Authorization: Bearer abc123.def key=AIzaSyA12345678901234567890 sk-proj-1234567890123456 ya29.abcdef0123456789');
  assert.doesNotMatch(out, /abc123|AIzaSy|sk-proj|ya29\./);
  assert.match(out, /Bearer \[REDACTED\]/);
});

test('resolvePermissionOutcome chooses explicit outcome, else reject_once, never reject_always', () => {
  assert.deepEqual(
    resolvePermissionOutcome(
      { options: [{ kind: 'allow_once', optionId: 'a1' }, { kind: 'reject_always', optionId: 'ra' }, { kind: 'reject_once', optionId: 'ro' }] },
      undefined
    ),
    { outcome: 'selected', optionId: 'ro' }
  );
  assert.deepEqual(
    resolvePermissionOutcome(
      { options: [{ kind: 'allow_once', optionId: 'a1' }, { kind: 'reject_always', optionId: 'ra' }] },
      undefined
    ),
    { outcome: 'cancelled' }
  );
  assert.deepEqual(
    resolvePermissionOutcome(
      { options: [{ kind: 'reject_once', optionId: '' }, { kind: 'reject_always', optionId: 'ra' }] },
      undefined
    ),
    { outcome: 'cancelled' }
  );
  assert.deepEqual(
    resolvePermissionOutcome({ options: [] }, { outcome: 'selected', optionId: 'a1' }),
    { outcome: 'selected', optionId: 'a1' }
  );
  assert.deepEqual(
    resolvePermissionOutcome({ options: [{ kind: 'reject_once', optionId: 'ro' }] }, { outcome: 'cancelled' }),
    { outcome: 'cancelled' }
  );
});

test('connect handles stdout noise, rich JSON-RPC errors, stderr tail, and clean close', async () => {
  const script = `
    process.stdout.write('WARNING: non-json noise line\\n');
    process.stderr.write('stderr diagnostic Bearer secretToken123\\n');
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }) + '\\n');
        } else if (m.method === 'fail/auth') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Auth needed', data: { details: 'Token expired' } } }) + '\\n');
        }
      }
    });
  `;
  const wire = connect(process.execPath, process.cwd(), {}, { command: process.execPath, args: ['-e', script] });
  try {
    const init = await wire.rpc('initialize', { protocolVersion: 1 });
    assert.equal(init.protocolVersion, 1);
    assert.equal(wire.ignoredStdoutNoiseLines, 1);
    await assert.rejects(
      () => wire.rpc('fail/auth', {}),
      err => err.code === -32000 && err.kind === 'auth' && /Auth needed: Token expired/.test(err.message)
    );
    assert.match(wire.stderrTail, /stderr diagnostic Bearer \[REDACTED\]/);
  } finally {
    await wire.close();
  }
  assert.equal(wire.alive, false);
});

test('connect forwards POSIX and TLS env vars while filtering unrelated secrets', async () => {
  const posixKeys = [
    'HOME', 'USER', 'LOGNAME', 'TMPDIR',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
    'LANG', 'LC_ALL', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  ];
  const saved = new Map();
  for (const key of [...posixKeys, 'UNRELATED_SECRET_KEY']) {
    saved.set(key, process.env[key]);
  }
  const script = `
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { env: process.env } }) + '\\n');
      }
    });
  `;
  let wire;
  try {
    for (const key of posixKeys) process.env[key] = `val_${key}`;
    process.env.UNRELATED_SECRET_KEY = 'must-not-leak';
    wire = connect(process.execPath, process.cwd(), {}, { command: process.execPath, args: ['-e', script] });
    const res = await wire.rpc('env/get', {});
    for (const key of posixKeys) {
      assert.equal(res.env[key], `val_${key}`, `expected ${key} to be forwarded`);
    }
    assert.equal(res.env.UNRELATED_SECRET_KEY, undefined);
  } finally {
    await wire?.close();
    for (const [key, val] of saved.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
});

test('rpc supports AbortSignal for immediate pre-abort and prompt in-flight cancellation', async () => {
  const script = `
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.method === 'ping') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true } }) + '\\n');
        } else if (m.method === 'slow') {
          setTimeout(() => {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { late: true } }) + '\\n');
          }, 5000).unref();
        }
      }
    });
  `;
  const wire = connect(process.execPath, process.cwd(), {}, { command: process.execPath, args: ['-e', script] });
  try {
    await assert.rejects(
      () => wire.rpc('ping', {}, 5000, AbortSignal.abort()),
      err => err.kind === 'aborted'
    );

    const ac = new AbortController();
    const start = Date.now();
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(
      () => wire.rpc('slow', {}, 10_000, ac.signal),
      err => err.kind === 'aborted'
    );
    assert.ok(Date.now() - start < 1000, 'in-flight rpc abort should reject promptly');

    const res = await wire.rpc('ping', {}, 5000, new AbortController().signal);
    assert.deepEqual(res, { ok: true });
  } finally {
    await wire.close();
  }
});

test('maxFrameBytes measures UTF-8 byte length, destroys stdout, and rejects pending RPCs immediately', async () => {
  const script = `
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        // 150 cyrillic chars = 150 UTF-16 code units, but 300 UTF-8 bytes (> 200 maxFrameBytes).
        process.stdout.write('ж'.repeat(150));
      }
    });
  `;
  const wire = connect(
    process.execPath,
    process.cwd(),
    {},
    { command: process.execPath, args: ['-e', script], maxFrameBytes: 200 }
  );
  try {
    const start = Date.now();
    await assert.rejects(
      () => wire.rpc('initialize', { protocolVersion: 1 }, 10_000),
      /exceeded maximum buffer/
    );
    assert.ok(Date.now() - start < 1000, 'maxFrameBytes violation should reject promptly');
    assert.equal(wire.alive, false);
  } finally {
    await wire.close();
  }
});

test('quota.cjs negative cache avoids respawning within ERROR_CACHE_MS and respects refresh and expiry', async () => {
  assert.equal(ERROR_CACHE_MS, 30_000);
  let now = 1_000_000;
  let verifyCalls = 0;
  const tracker = createStatusTracker({
    resolveExe: () => process.execPath,
    verifyExe: async () => {
      verifyCalls += 1;
      throw Error(`auth failure #${verifyCalls}`);
    },
    now: () => now,
  });

  const first = await tracker.probe();
  assert.equal(first.ok, false);
  assert.match(first.reason, /auth failure #1/);
  assert.equal(verifyCalls, 1);

  now += 10_000;
  const cached = await tracker.probe();
  assert.equal(cached.ok, false);
  assert.match(cached.reason, /auth failure #1/);
  assert.equal(verifyCalls, 1, 'should return cached error within ERROR_CACHE_MS');

  const refreshed = await tracker.probe({ refresh: true });
  assert.equal(refreshed.ok, false);
  assert.match(refreshed.reason, /auth failure #2/);
  assert.equal(verifyCalls, 2, 'refresh: true should bypass negative cache');

  now += ERROR_CACHE_MS + 1;
  const expired = await tracker.probe();
  assert.equal(expired.ok, false);
  assert.match(expired.reason, /auth failure #3/);
  assert.equal(verifyCalls, 3, 'expired negative cache should re-probe');
});

test('quota.cjs forwards AbortSignal to initialize and session/new RPCs', async () => {
  const hangOnSessionNew = `
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { version: '1.5.16' } } }) + '\\n');
        }
        // Intentionally never answer session/new
      }
    });
  `;
  const tracker = createStatusTracker({
    resolveExe: () => process.execPath,
    connect: (exe, cwd, handlers) => connect(exe, cwd, handlers, {
      command: process.execPath,
      args: ['-e', hangOnSessionNew],
    }),
  });
  const ac = new AbortController();
  const start = Date.now();
  setTimeout(() => ac.abort(), 80);
  const res = await tracker.probe({ refresh: true, signal: ac.signal });
  assert.equal(res.ok, false);
  assert.match(res.reason, /cancelled/i);
  assert.ok(Date.now() - start < 2000, 'probe should abort promptly during session/new');
});

test('p.stdin error rejects pending RPC promptly before process close', async () => {
  const script = `
    const { spawn } = require('node:child_process');
    const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: true,
    });
    g.unref();
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { grandchildPid: g.pid } }) + '\\n');
    setTimeout(() => process.exit(0), 20);
  `;
  let grandchildPid;
  const wire = connect(
    process.execPath,
    process.cwd(),
    {
      onUpdate(params) {
        if (typeof params?.grandchildPid === 'number') grandchildPid = params.grandchildPid;
      },
    },
    { command: process.execPath, args: ['-e', script] }
  );
  try {
    const start = Date.now();
    await assert.rejects(
      () => wire.rpc('large_write', { payload: 'x'.repeat(256 * 1024) }, 10_000),
      /stdin error|stdin is not writable|ended/i
    );
    assert.ok(Date.now() - start < 1500, 'stdin error should reject pending RPC promptly before close');
    assert.equal(wire.alive, false);
  } finally {
    if (grandchildPid) {
      try { process.kill(grandchildPid); } catch {}
    }
    await wire.close();
  }
});

test('quota.cjs aborts during initialize without poisoning the negative cache', async () => {
  const hangOnInit = `
    process.stdin.resume();
    setTimeout(() => process.exit(0), 5000).unref();
  `;
  const okScript = `
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { version: '1.5.16' } } }) + '\\n');
        } else if (m.method === 'session/new') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's1', _meta: { antigravity: { tier: { name: 'Pro', id: 'pro' } } } } }) + '\\n');
        } else if (m.method === 'session/close') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\n');
        }
      }
    });
  `;
  let attempt = 0;
  const tracker = createStatusTracker({
    resolveExe: () => process.execPath,
    connect: (exe, cwd, handlers) => {
      attempt += 1;
      return connect(exe, cwd, handlers, {
        command: process.execPath,
        args: ['-e', attempt === 1 ? hangOnInit : okScript],
      });
    },
  });

  const ac = new AbortController();
  const start = Date.now();
  setTimeout(() => ac.abort(), 50);
  const aborted = await tracker.probe({ signal: ac.signal });
  assert.equal(aborted.ok, false);
  assert.match(aborted.reason, /cancelled/i);
  assert.ok(Date.now() - start < 2000, 'probe should abort promptly during initialize');

  const recovered = await tracker.probe();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.cliVersion, '1.5.16');
  assert.deepEqual(recovered.tier, { name: 'Pro', id: 'pro' });
  assert.equal(attempt, 2);
});
