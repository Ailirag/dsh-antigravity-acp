'use strict';

const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { PromptWatchdog } = require('./prompt-watchdog.cjs');

const STDERR_LIMIT = 16 * 1024;
const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 60_000;
const DEFAULT_PROMPT_IDLE_MS = 300_000;
const DEFAULT_PROMPT_WORK_IDLE_MS = 1_800_000;

function resolvePermissionOutcome(params, outcome) {
  if (outcome && typeof outcome === 'object') return outcome;
  const options = Array.isArray(params?.options) ? params.options : [];
  const reject = options.find(o => o?.kind === 'reject_once' && typeof o?.optionId === 'string' && o.optionId);
  if (reject) return { outcome: 'selected', optionId: reject.optionId };
  return { outcome: 'cancelled' };
}

function redact(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_SK]')
    .replace(/\bya29\.[0-9A-Za-z._-]{16,}\b/g, '[REDACTED_OAUTH]');
}

function connect(exe, cwd, handlers = {}, options = {}) {
  const { onUpdate, onPermission } = handlers;
  const initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
  const operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
  const promptIdleTimeoutMs = options.promptIdleTimeoutMs ?? DEFAULT_PROMPT_IDLE_MS;
  const promptWorkIdleTimeoutMs = options.promptWorkIdleTimeoutMs ?? DEFAULT_PROMPT_WORK_IDLE_MS;
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;

  const allowedEnv = new Set([
    'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA',
    'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'PROGRAMDATA',
    'USERNAME', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PATH',
    'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
    'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'LANG', 'LC_ALL',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  ]);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k, v]) => allowedEnv.has(k.toUpperCase()) && v !== undefined)
  );

  const spawnCommand = options.command ?? exe;
  const spawnArgs = options.args ?? ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false'];
  const p = spawn(spawnCommand, spawnArgs, {
    cwd,
    env,
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let next = 0;
  let buf = '';
  let failure;
  let stderrTail = '';
  let ignoredStdoutNoiseLines = 0;
  let settled = false;
  let exitCode = null;
  let exitSignal = null;
  const pending = new Map();
  const watchdogs = new Map();

  let resolveExit;
  const exited = new Promise(resolve => { resolveExit = resolve; });
  let processEnded = false;
  let resolveProcessEnd;
  const processEnd = new Promise(resolve => { resolveProcessEnd = resolve; });

  const finishProcess = (code, sig, extra) => {
    if (settled) return;
    settled = true;
    exitCode = code;
    exitSignal = sig;
    if (extra && !stderrTail) stderrTail = redact(extra).slice(-STDERR_LIMIT);
    const tail = stderrTail.trim();
    const status = sig ? `signal ${sig}` : `code ${String(code)}`;
    const detail = tail ? `: ${tail}` : '';
    failure ??= Error(`Antigravity ACP process ended (${status}${detail})`);
    for (const entry of pending.values()) entry.reject(failure);
    pending.clear();
    for (const wd of watchdogs.values()) wd.dispose();
    watchdogs.clear();
    resolveExit({ code, signal: sig, stderrTail });
  };

  p.stderr?.setEncoding('utf8');
  p.stderr?.on('data', chunk => {
    stderrTail = redact((stderrTail + chunk).slice(-STDERR_LIMIT));
  });
  p.once('error', err => {
    processEnded = true;
    resolveProcessEnd();
    finishProcess(null, null, `spawn failed: ${err.message}`);
  });
  p.once('close', (code, sig) => {
    processEnded = true;
    resolveProcessEnd();
    finishProcess(code, sig);
  });
  p.stdin.on('error', err => {
    if (!settled) {
      failure ??= Error(`Antigravity ACP stdin error: ${err.message}`);
      finishProcess(null, null, `stdin error: ${err.message}`);
      void close().catch(() => {});
    }
  });

  const write = frame => {
    if (failure || settled) return;
    if (!p.stdin.writable) {
      failure ??= Error('Antigravity ACP stdin is not writable');
      finishProcess(null, null, 'stdin is not writable');
      void close().catch(() => {});
      return;
    }
    try {
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
    } catch (err) {
      failure ??= Error(`Antigravity ACP stdin error: ${err.message}`);
      finishProcess(null, null, `stdin error: ${err.message}`);
      void close().catch(() => {});
    }
  };

  p.stdout.setEncoding('utf8');
  p.stdout.on('data', s => {
    if (settled) return;
    buf += s;
    if (Buffer.byteLength(buf, 'utf8') > maxFrameBytes) {
      buf = '';
      failure ??= Error('Antigravity ACP stdout frame exceeded maximum buffer');
      try { p.stdout.destroy(); } catch {}
      finishProcess(null, null, 'stdout frame exceeded maximum buffer');
      void close();
      return;
    }
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        ignoredStdoutNoiseLines += 1;
        continue;
      }
      if (!m || typeof m !== 'object') {
        ignoredStdoutNoiseLines += 1;
        continue;
      }
      if (m.method && m.id !== undefined) {
        if (m.method === 'session/request_permission') {
          const sid = m.params?.sessionId;
          const releasePerm = sid ? watchdogs.get(sid)?.beginPermission() : undefined;
          Promise.resolve()
            .then(() => onPermission?.(m.params))
            .then(
              outcome => {
                releasePerm?.();
                write({ id: m.id, result: { outcome: resolvePermissionOutcome(m.params, outcome) } });
              },
              () => {
                releasePerm?.();
                write({ id: m.id, result: { outcome: resolvePermissionOutcome(m.params, undefined) } });
              }
            );
        } else {
          write({ id: m.id, error: { code: -32601, message: 'Disabled' } });
        }
      } else if (m.method === 'session/update') {
        const sid = m.params?.sessionId;
        if (sid) watchdogs.get(sid)?.noteUpdate(m.params);
        onUpdate?.(m.params);
      } else if (pending.has(m.id)) {
        const q = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) {
          const code = Number(m.error.code) || 0;
          const msg = typeof m.error.message === 'string' && m.error.message.trim()
            ? m.error.message.trim()
            : `code ${code}`;
          const rawDetails = m.error.data?.details;
          const details = typeof rawDetails === 'string' && rawDetails.trim()
            ? `: ${redact(rawDetails.trim())}`
            : '';
          const error = Error(`Antigravity ACP rejected ${q.method} (${code}): ${msg}${details}`);
          error.code = code;
          error.data = m.error.data;
          error.kind = code === -32000 ? 'auth' : 'protocol';
          q.reject(error);
        } else {
          q.resolve(m.result);
        }
      }
    }
  });

  function rpc(method, params, timeoutMs, signal) {
    const deadline = timeoutMs ?? (method === 'initialize' ? initTimeoutMs : operationTimeoutMs);
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = Error(`Antigravity ACP ${method} cancelled`);
        err.kind = 'aborted';
        return reject(err);
      }
      if (failure) return reject(failure);
      if (settled) return reject(Error('Antigravity ACP process already exited'));
      const id = ++next;
      let timer;
      let onAbort;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };
      pending.set(id, {
        method,
        resolve: value => { cleanup(); resolve(value); },
        reject: err => { cleanup(); reject(err); },
      });
      if (signal) {
        onAbort = () => {
          if (!pending.has(id)) return;
          pending.delete(id);
          cleanup();
          const err = Error(`Antigravity ACP ${method} cancelled`);
          err.kind = 'aborted';
          reject(err);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (Number.isFinite(deadline) && deadline > 0) {
        timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          cleanup();
          const err = Error(`Antigravity ACP ${method} timed out after ${deadline}ms`);
          err.kind = 'timeout';
          reject(err);
        }, deadline);
        timer.unref?.();
      }
      write({ id, method, params });
    });
  }

  function notify(method, params) {
    write({ method, params });
  }

  function holdWatchdog(sessionId) {
    return watchdogs.get(sessionId)?.hold() ?? (() => {});
  }

  async function prompt(params, signal) {
    const sid = params?.sessionId;
    if (signal?.aborted) {
      const err = Error('Antigravity ACP cancelled');
      err.kind = 'aborted';
      throw err;
    }
    if (sid && watchdogs.has(sid)) {
      throw Error('An ACP prompt is already running for this session');
    }

    let rejectStall;
    const stalled = new Promise((_, reject) => { rejectStall = reject; });
    let watchdog;
    if (sid) {
      watchdog = new PromptWatchdog(promptIdleTimeoutMs, promptWorkIdleTimeoutMs, (busy, ms) => {
        const err = Error(`Antigravity ACP session/prompt timed out: no ${busy ? 'tool/permission ' : ''}progress for ${ms}ms`);
        err.kind = 'timeout';
        rejectStall(err);
        void close().catch(() => {});
      });
      watchdogs.set(sid, watchdog);
      watchdog.arm();
    }

    // No fixed RPC deadline on session/prompt: PromptWatchdog owns progress-based timeout.
    const rpcPromise = rpc('session/prompt', params, 0);
    const raced = Promise.race([rpcPromise, stalled]);

    if (!signal) {
      try {
        return await raced;
      } finally {
        watchdog?.dispose();
        if (sid && watchdogs.get(sid) === watchdog) watchdogs.delete(sid);
      }
    }

    return new Promise((resolve, reject) => {
      let done = false;
      let aborting = false;
      let cancelTimer;
      const finish = fn => {
        if (done) return;
        done = true;
        if (cancelTimer) clearTimeout(cancelTimer);
        signal.removeEventListener('abort', onAbort);
        watchdog?.dispose();
        if (sid && watchdogs.get(sid) === watchdog) watchdogs.delete(sid);
        fn();
      };
      const onAbort = () => {
        if (aborting) return;
        aborting = true;
        if (sid) notify('session/cancel', { sessionId: sid });
        cancelTimer = setTimeout(() => {
          void close().finally(() => {
            const err = Error('Antigravity ACP cancelled');
            err.kind = 'aborted';
            finish(() => reject(err));
          });
        }, 1500);
        cancelTimer.unref?.();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      raced.then(
        val => {
          if (aborting) {
            const err = Error('Antigravity ACP cancelled');
            err.kind = 'aborted';
            finish(() => reject(err));
          } else {
            finish(() => resolve(val));
          }
        },
        err => {
          if (aborting) {
            const abortErr = Error('Antigravity ACP cancelled');
            abortErr.kind = 'aborted';
            finish(() => reject(abortErr));
          } else {
            finish(() => reject(err));
          }
        }
      );
    });
  }

  let closing;
  async function close() {
    if (closing) return closing;
    closing = (async () => {
      for (const wd of watchdogs.values()) wd.dispose();
      watchdogs.clear();
      try {
        p.stdin.end();
      } catch {}
      const timedOut = await Promise.race([
        processEnd.then(() => false),
        delay(1200, true, { ref: false }),
      ]);
      if (timedOut && !processEnded) {
        if (process.platform === 'win32' && p.pid) {
          try {
            const killer = spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            killer.on('error', () => {
              try { p.kill('SIGKILL'); } catch {}
            });
            killer.unref?.();
          } catch {
            try { p.kill('SIGKILL'); } catch {}
          }
        } else {
          try { p.kill('SIGKILL'); } catch {}
        }
        await Promise.race([processEnd, delay(1500, true, { ref: false })]);
      }
      if (!settled) {
        try { p.stdout?.destroy(); } catch {}
        try { p.stderr?.destroy(); } catch {}
        finishProcess(exitCode, exitSignal);
      }
    })();
    return closing;
  }

  return {
    rpc,
    prompt,
    notify,
    holdWatchdog,
    close,
    exited,
    get alive() { return !settled && p.exitCode === null && !failure; },
    get pid() { return p.pid; },
    get stderrTail() { return stderrTail; },
    get ignoredStdoutNoiseLines() { return ignoredStdoutNoiseLines; },
  };
}

module.exports = { connect, redact, resolvePermissionOutcome };
