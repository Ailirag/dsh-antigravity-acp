'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { connect, redact } = require('../acp.cjs');

test('redacts tokens and API keys from stderr', () => {
  const out = redact('Authorization: Bearer abc123.def key=AIzaSyA12345678901234567890 sk-proj-1234567890123456 ya29.abcdef0123456789');
  assert.doesNotMatch(out, /abc123|AIzaSy|sk-proj|ya29\./);
  assert.match(out, /Bearer \[REDACTED\]/);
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

