'use strict';

const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'error', 'rejected']);

class PromptWatchdog {
  constructor(idleMs = 300_000, workIdleMs = 1_800_000, onTimeout) {
    this.idleMs = idleMs;
    this.workIdleMs = workIdleMs;
    this.onTimeout = onTimeout;
    for (const value of [idleMs, workIdleMs]) {
      if (!Number.isFinite(value) || value <= 0 || value > 2147483647) {
        throw new RangeError('Prompt inactivity timeouts must be positive finite timer durations');
      }
    }
    this.timer = undefined;
    this.holds = 0;
    this.permissions = 0;
    this.tools = new Set();
    this.disposed = false;
    this.fired = false;
  }

  arm() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed || this.fired) return;
    const busy = this.holds > 0 || this.permissions > 0 || this.tools.size > 0;
    const duration = busy ? this.workIdleMs : this.idleMs;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.fired) return;
      this.fired = true;
      this.onTimeout?.(busy, duration);
    }, duration);
    this.timer.unref?.();
  }

  noteUpdate(notification) {
    if (this.disposed || this.fired) return;
    const update = notification?.update;
    if (update && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
      const id = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : null;
      if (id) {
        if (TERMINAL_TOOL_STATUSES.has(update.status)) {
          this.tools.delete(id);
        } else if (update.sessionUpdate === 'tool_call' || update.status === 'pending' || update.status === 'in_progress') {
          this.tools.add(id);
        }
      }
    }
    this.arm();
  }

  hold() {
    return this.acquire('holds');
  }

  beginPermission() {
    return this.acquire('permissions');
  }

  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.tools.clear();
    this.holds = 0;
    this.permissions = 0;
  }

  acquire(kind) {
    if (this.disposed || this.fired) return () => {};
    this[kind] += 1;
    this.arm();
    let released = false;
    return () => {
      if (released || this.disposed || this.fired) return;
      released = true;
      this[kind] = Math.max(0, this[kind] - 1);
      this.arm();
    };
  }
}

module.exports = { PromptWatchdog };
