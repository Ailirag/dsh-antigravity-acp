'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  resolveExecutable,
  normalizeSha256,
  verify,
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
  isCommittedRow,
  models,
  info,
} = require('../index.cjs');

const text = value => [{ type: 'text', text: value }];

const messages = [
  { role: 'system', source: { kind: 'system-prompt' }, content: text('base instructions') },
  { role: 'user', source: { kind: 'user' }, content: text('OLD_USER_MARKER') },
  { role: 'assistant', source: { kind: 'model' }, content: text('OLD_ASSISTANT_MARKER') },
  { role: 'user', source: { kind: 'user' }, content: text('NEW_USER_MARKER') },
  { role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [] }, content: text('late runtime context') },
];

test('normal ACP prompt contains only the latest user turn', () => {
  const prompt = currentPrompt(messages);
  assert.equal(prompt, 'NEW_USER_MARKER');
  assert.doesNotMatch(prompt, /OLD_USER_MARKER|OLD_ASSISTANT_MARKER|base instructions/);
});

test('current system snapshot is extracted without conversation replay', () => {
  const prompt = systemPrompt(messages, true);
  assert.match(prompt, /base instructions/);
  assert.match(prompt, /late runtime context/);
  assert.doesNotMatch(prompt, /OLD_USER_MARKER|NEW_USER_MARKER|OLD_ASSISTANT_MARKER/);
});

test('one-time recovery seed retains committed conversation and handles non-text blocks safely', () => {
  const mixed = [
    ...messages.slice(0, 3),
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { name: 'shot.png' } }, { type: 'text', text: 'NEW_USER_MARKER' }] },
  ];
  const prompt = recoveryPrompt(mixed);
  assert.match(prompt, /OLD_USER_MARKER/);
  assert.match(prompt, /OLD_ASSISTANT_MARKER/);
  assert.match(prompt, /\[image: shot\.png\]/);
  assert.match(prompt, /NEW_USER_MARKER/);
});

test('deltaPrompt prepends external turns before current prompt', () => {
  const d = deltaPrompt([{ role: 'assistant', content: text('EXTERNAL_DEEPSEEK_REPLY') }], 'FOLLOWUP');
  assert.match(d, /EXTERNAL_DEEPSEEK_REPLY/);
  assert.match(d, /FOLLOWUP$/);
});

test('DSH model ids expose Neon, Hydrogen, Carbon, Claude, and Orchestrator models', () => {
  for (const model of ['gemini-4-neon', 'gemini-4-hydrogen']) {
    for (const thoughtLevel of ['low', 'medium', 'high', 'xhigh']) {
      const id = `${model}-${thoughtLevel}`;
      assert.ok(models.includes(id), `${id} is missing`);
      assert.deepEqual(modelConfig(id), { model, thoughtLevel });
    }
  }
  assert.ok(models.includes('claude-sonnet-5-5-medium'));
  assert.deepEqual(modelConfig('gemini-pro-orchestrator-neon'), { model: 'gemini-pro-orchestrator-neon', thoughtLevel: undefined });
  assert.match(info('antigravity-acp', 'gemini-4-hydrogen-xhigh').name, /Hydrogen · Extra/);
});

test('usageFromPrompt and isPermittedMcpTitle work accurately', () => {
  const u = usageFromPrompt({ usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 20, thoughtTokens: 15 } });
  assert.deepEqual(u, { inputTokens: 100, outputTokens: 30, totalTokens: 150, cacheReadTokens: 20, reasoningTokens: 15 });
  assert.equal(isPermittedMcpTitle('Run mcp_dsh_tools_read', new Set(['read'])), true);
  assert.equal(isPermittedMcpTitle('Run mcp_dsh_tools_read (a.txt)', new Set(['read'])), true);
  assert.equal(isPermittedMcpTitle('Run write_file', new Set(['read', 'write'])), false);
});

test('current system snapshot is inlined without replaying old turns', () => {
  const prompt = composePrompt(systemPrompt(messages, true), currentPrompt(messages));
  assert.match(prompt, /base instructions|late runtime context/);
  assert.match(prompt, /NEW_USER_MARKER/);
  assert.doesNotMatch(prompt, /OLD_USER_MARKER|OLD_ASSISTANT_MARKER/);
});

test('deduplicates 4 historical system messages and 7 runtime-context snapshots to latest only', () => {
  const hist = [
    { role: 'system', source: { kind: 'system-prompt' }, content: text('BASE_SYS_V1 skills: [a]') },
    { role: 'user', source: { kind: 'user' }, content: text('u1') },
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'task-memory', text: 'TASK MEMORY v1' }, { name: 'env', text: 'cwd=/proj' }] }, content: text('<system-reminder>TASK MEMORY v1\ncwd=/proj</system-reminder>') },
    { role: 'system', source: { kind: 'system-prompt' }, content: text('BASE_SYS_V2 skills: [a]') },
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'task-memory', text: 'TASK MEMORY v2' }, { name: 'env', text: 'cwd=/proj' }] }, content: text('<system-reminder>TASK MEMORY v2\ncwd=/proj</system-reminder>') },
    { role: 'system', source: { kind: 'system-prompt' }, content: text('BASE_SYS_V3 skills: [a]') },
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'task-memory', text: 'TASK MEMORY v3' }, { name: 'env', text: 'cwd=/proj' }] }, content: text('<system-reminder>TASK MEMORY v3\ncwd=/proj</system-reminder>') },
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'task-memory', text: 'TASK MEMORY v4' }, { name: 'env', text: 'cwd=/proj' }] }, content: text('<system-reminder>TASK MEMORY v4\ncwd=/proj</system-reminder>') },
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'task-memory', text: 'TASK MEMORY v5' }, { name: 'env', text: 'cwd=/proj' }] }, content: text('<system-reminder>TASK MEMORY v5\ncwd=/proj</system-reminder>') },
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'task-memory', text: 'TASK MEMORY v6' }, { name: 'env', text: 'cwd=/proj' }] }, content: text('<system-reminder>TASK MEMORY v6\ncwd=/proj</system-reminder>') },
    { role: 'system', source: { kind: 'system-prompt' }, content: text('BASE_SYS_V4 danger-full-access') },
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'task-memory', text: 'TASK MEMORY v7' }, { name: 'env', text: 'cwd=/proj' }] }, content: text('<system-reminder>TASK MEMORY v7\ncwd=/proj</system-reminder>') },
    { role: 'user', source: { kind: 'user' }, content: text('u2') },
  ];
  const sp = systemPrompt(hist, true);
  assert.match(sp, /BASE_SYS_V4 danger-full-access/);
  assert.doesNotMatch(sp, /BASE_SYS_V1|BASE_SYS_V2|BASE_SYS_V3/);
  assert.match(sp, /TASK MEMORY v7/);
  assert.doesNotMatch(sp, /TASK MEMORY v[1-6]/);
  assert.equal(sp.match(/TASK MEMORY/g)?.length, 1);
  assert.equal(sp.match(/BASE_SYS_V/g)?.length, 1);
});

test('buildTurnContextUpdate sends empty prefix when unchanged and only changed sections/system on updates', () => {
  const mkHist = (sysText, memText, extra = []) => [
    { role: 'system', source: { kind: 'system-prompt' }, content: text(sysText) },
    {
      role: 'user',
      source: {
        kind: 'runtime-context',
        form: 'snapshot',
        sections: [
          { name: 'skills', text: 'SKILLS_LIST_STABLE' },
          { name: 'task-memory', text: memText },
        ],
      },
      content: text(`SKILLS_LIST_STABLE\n\n${memText}`),
    },
    ...extra,
    { role: 'user', source: { kind: 'user' }, content: text('USER_Q') },
  ];

  // Turn 1 (fresh)
  const h1 = mkHist('POLICY_READ_ONLY', 'TASK_MEM_1');
  const t1 = buildTurnContextUpdate(h1, true, undefined, undefined, true);
  assert.equal(t1.isUpdate, false);
  assert.match(t1.systemBlock, /POLICY_READ_ONLY/);
  assert.match(t1.systemBlock, /SKILLS_LIST_STABLE/);
  assert.match(t1.systemBlock, /TASK_MEM_1/);

  // Turn 2 (unchanged) -> empty systemBlock, composePrompt returns bare user prompt
  const t2 = buildTurnContextUpdate(h1, true, undefined, t1.nextState, false);
  assert.equal(t2.systemBlock, '');
  assert.equal(composePrompt(t2.systemBlock, 'USER_Q'), 'USER_Q');

  // Turn 3 (only task-memory changed, skills & base system unchanged, plus one-off notice)
  const h3 = mkHist('POLICY_READ_ONLY', 'TASK_MEM_2', [
    { id: 'notice-1', role: 'user', source: { kind: 'compaction', form: 'notice', summary: 'compacted' }, content: text('ONE_OFF_NOTICE') },
  ]);
  const t3 = buildTurnContextUpdate(h3, true, undefined, t2.nextState, false);
  assert.match(t3.systemBlock, /\[Updated DSH runtime context/);
  assert.match(t3.systemBlock, /TASK_MEM_2/);
  assert.match(t3.systemBlock, /ONE_OFF_NOTICE/);
  assert.doesNotMatch(t3.systemBlock, /POLICY_READ_ONLY/);
  assert.doesNotMatch(t3.systemBlock, /SKILLS_LIST_STABLE/);
  assert.doesNotMatch(t3.systemBlock, /TASK_MEM_1/);

  // Turn 4 (base system changed, notice NOT repeated)
  const h4 = mkHist('POLICY_DANGER_FULL_ACCESS', 'TASK_MEM_2', [
    { id: 'notice-1', role: 'user', source: { kind: 'compaction', form: 'notice', summary: 'compacted' }, content: text('ONE_OFF_NOTICE') },
  ]);
  const t4 = buildTurnContextUpdate(h4, true, undefined, t3.nextState, false);
  assert.match(t4.systemBlock, /\[Updated DSH system instructions/);
  assert.match(t4.systemBlock, /POLICY_DANGER_FULL_ACCESS/);
  assert.doesNotMatch(t4.systemBlock, /POLICY_READ_ONLY/);
  assert.doesNotMatch(t4.systemBlock, /ONE_OFF_NOTICE/);
  assert.doesNotMatch(t4.systemBlock, /TASK_MEM_2/);
});

test('compact-checkpoint is committed, not ephemeral, and preserved across compactionPrompt and recoveryPrompt', () => {
  const cp = {
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' },
    content: text('SUMMARY_FROM_COMPACTION_1'),
  };
  assert.equal(isCommittedRow(cp), true);
  const eff = extractEffectiveContext([cp], true);
  assert.equal(eff.ephemerals.length, 0);

  const hist = [
    cp,
    { role: 'user', source: { kind: 'user' }, content: text('FOLLOWUP_TASK') },
    { role: 'assistant', source: { kind: 'model' }, content: text('PROGRESS_NOTES') },
    { role: 'user', source: { kind: 'user' }, content: text('Summarize the session above.') },
  ];
  const cpPrompt = compactionPrompt(hist);
  assert.match(cpPrompt, /SUMMARY_FROM_COMPACTION_1/);
  assert.match(cpPrompt, /FOLLOWUP_TASK/);
  assert.match(cpPrompt, /Summarize the session above\./);
  assert.doesNotMatch(cpPrompt, /Recover this conversation once in a new native ACP session/);

  const rec = recoveryPrompt(hist.slice(0, 2));
  assert.match(rec, /SUMMARY_FROM_COMPACTION_1/);
  assert.match(rec, /FOLLOWUP_TASK/);
});

test('tool-registry developer messages are excluded from isCommittedRow', () => {
  const devToolAdd = {
    role: 'developer',
    source: { kind: 'tool-registry' },
    content: [{ type: 'tool-addition', toolName: 'read' }, { type: 'tool-removal', toolName: 'old_tool' }],
  };
  assert.equal(isCommittedRow(devToolAdd), false);
  const rec = recoveryPrompt([
    { role: 'user', source: { kind: 'user' }, content: text('HELLO') },
    devToolAdd,
  ]);
  assert.doesNotMatch(rec, /\[developer\]/);
});

test('buildTurnContextUpdate tracks >64 ephemerals monotonically without reinjection loop and detects removals', () => {
  const mkEphemeral = i => ({
    id: `eph-${i}`,
    role: 'user',
    source: { kind: 'notice', form: 'notice' },
    content: text(`EPHEMERAL_MARKER_${i}`),
  });
  const base = [
    { role: 'system', source: { kind: 'system-prompt' }, content: text('BASE') },
    { role: 'user', source: { kind: 'workspace', form: 'instructions' }, content: text('WS_RULES') },
    { role: 'user', source: { kind: 'task-memory', form: 'snapshot' }, content: text('MEM_SNAP') },
  ];

  // Turn 1 with 70 ephemerals
  const ephs = Array.from({ length: 70 }, (_, i) => mkEphemeral(i));
  let state = buildTurnContextUpdate([...base, ...ephs], true, undefined, undefined, true).nextState;

  // Turns 2..5 adding one new ephemeral each: older ephemerals 0..69 must NEVER re-appear!
  for (let i = 70; i < 75; i++) {
    ephs.push(mkEphemeral(i));
    const upd = buildTurnContextUpdate([...base, ...ephs], true, undefined, state, false);
    assert.match(upd.systemBlock, new RegExp(`EPHEMERAL_MARKER_${i}`));
    assert.doesNotMatch(upd.systemBlock, /EPHEMERAL_MARKER_0\b/);
    assert.doesNotMatch(upd.systemBlock, /EPHEMERAL_MARKER_5\b/);
    // Pure newEphemerals update must NOT be wrapped as [Current DSH system instructions]
    const composed = composePrompt(upd.systemBlock, 'USER_TURN', { isUpdate: upd.isUpdate });
    assert.doesNotMatch(composed, /\[Current DSH system instructions\]/);
    state = upd.nextState;
  }

  // Turn 6: unchanged -> empty systemBlock
  const unchanged = buildTurnContextUpdate([...base, ...ephs], true, undefined, state, false);
  assert.equal(unchanged.systemBlock, '');

  // Turn 7: remove snapshot kind 'task-memory' and clear workspace instructions
  const cleared = buildTurnContextUpdate([base[0], ...ephs], true, undefined, unchanged.nextState, false);
  assert.match(cleared.systemBlock, /workspace instructions — cleared/i);
  assert.match(cleared.systemBlock, /Context "task-memory" cleared/);
});

test('composePrompt keeps deltaPrompt outside [Current user message] and recoveryPrompt warns on trailing tools', () => {
  const delta = deltaPrompt([{ role: 'assistant', content: text('PREV_EXTERNAL') }], 'REAL_USER_ASK');
  const composed = composePrompt('[Updated DSH runtime context]\nCTX\n[/Updated DSH runtime context]', delta);
  const deltaEndIdx = composed.indexOf('=== END EXTERNAL CONTEXT DELTA ===');
  const curUserIdx = composed.indexOf('[Current user message');
  const askIdx = composed.indexOf('REAL_USER_ASK');
  assert.ok(deltaEndIdx >= 0 && curUserIdx > deltaEndIdx && askIdx > curUserIdx);

  const recWithTail = recoveryPrompt([
    { role: 'user', source: { kind: 'user' }, content: text('Write file') },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'write', arguments: '{"path":"a.txt"}' }] },
    { role: 'tool', toolCallId: 'c1', content: text('WROTE_OK') },
  ]);
  assert.match(recWithTail, /WITHOUT repeating already-completed tool actions/);
  assert.match(recWithTail, /WROTE_OK/);
});

test('resolveExecutable validates config.exe and falls back cleanly on missing binary', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-resolve-'));
  const fakeExe = path.join(tmp, 'agy-test.exe');
  const posixBinDir = path.join(tmp, '.local', 'bin');
  const posixAgy = path.join(posixBinDir, 'agy');
  fs.writeFileSync(fakeExe, 'stub');
  fs.mkdirSync(posixBinDir, { recursive: true });
  fs.writeFileSync(posixAgy, 'stub');
  try {
    assert.equal(resolveExecutable({ exe: fakeExe }), fakeExe);
    assert.equal(resolveExecutable({}, { AGY_ACP_EXE: fakeExe }, 'linux'), fakeExe);
    assert.equal(resolveExecutable({}, { HOME: tmp }, 'linux'), posixAgy);
    assert.throws(() => resolveExecutable({ exe: 123 }), /must be a string/);
    assert.throws(() => resolveExecutable({ exe: 'relative/agy' }), /must be absolute/);
    assert.throws(() => resolveExecutable({ exe: path.join(tmp, 'missing.exe') }), /not found/);
    assert.throws(() => resolveExecutable({}, {}, 'linux'), /Antigravity CLI \(agy\) not found/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('normalizeSha256 and verify fail closed on invalid pins, verify hashes, and deduplicate concurrent reads', async () => {
  assert.equal(normalizeSha256(undefined), undefined);
  const validPin = 'A'.repeat(64);
  assert.equal(normalizeSha256(`  ${validPin}  `), 'a'.repeat(64));

  for (const bad of ['', '   ', 'abc', 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), null, 42, {}]) {
    assert.throws(() => normalizeSha256(bad), /64-character hex string/);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-verify-'));
  const bin = path.join(tmp, 'fake-agy.bin');
  const payload = Buffer.from('antigravity-binary-v1');
  fs.writeFileSync(bin, payload);
  const goodHash = createHash('sha256').update(payload).digest('hex');
  const wrongHash = createHash('sha256').update('wrong').digest('hex');
  try {
    // Fail-closed on malformed pin even when verify() is called directly
    await assert.rejects(() => verify(bin, 'not-a-sha256'), /64-character hex string/);
    await assert.rejects(() => verify(bin, ''), /64-character hex string/);
    await assert.rejects(() => verify(bin, null), /64-character hex string/);

    // Valid match + concurrent dedup
    const origCreateReadStream = fs.createReadStream;
    let streamCount = 0;
    fs.createReadStream = (...args) => {
      streamCount += 1;
      return origCreateReadStream.apply(fs, args);
    };
    try {
      await Promise.all([
        verify(bin, goodHash.toUpperCase()),
        verify(bin, goodHash),
      ]);
      assert.equal(streamCount, 1, 'concurrent verify() calls for same file/pin should deduplicate');
      // Cached hit avoids re-reading
      await verify(bin, goodHash);
      assert.equal(streamCount, 1, 'cached verify() should not re-hash unchanged file');
    } finally {
      fs.createReadStream = origCreateReadStream;
    }

    // Wrong pin fails
    await assert.rejects(() => verify(bin, wrongHash), /SHA-256 does not match/);

    // Modifying the file invalidates the cached stat fingerprint and fails old pin
    fs.writeFileSync(bin, Buffer.from('antigravity-binary-v2-tampered'));
    await assert.rejects(() => verify(bin, goodHash), /SHA-256 does not match/);

    // Unpinned regular file succeeds; directory fails
    await verify(bin, undefined);
    await assert.rejects(() => verify(tmp, undefined), /not a regular file/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('market-index.json is clean UTF-8 without BOM, valid JSON, and has genuine RU/ZH strings with zero mojibake', t => {
  const indexPath = path.join(__dirname, '..', 'market-index.json');
  if (!fs.existsSync(indexPath)) {
    t.skip('market-index.json is not present in mirrored bundle layout');
    return;
  }
  const rawBytes = fs.readFileSync(indexPath);
  assert.equal(
    rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf,
    false,
    'market-index.json must not have a UTF-8 BOM'
  );
  const textContent = rawBytes.toString('utf8');
  assert.doesNotMatch(textContent, /Рџ|Рќ|СЃРѕ|жЏ|з»|йЂ|Ð[-¿]/, 'market-index.json must not contain UTF-8 mojibake');

  const data = JSON.parse(textContent);
  assert.equal(data.format, 1);
  assert.match(data.title.ru, /[А-Яа-яЁё]/);
  assert.match(data.title.zh, /[\u4e00-\u9fff]/);
  assert.match(data.description.ru, /[А-Яа-яЁё]/);
  assert.match(data.description.zh, /[\u4e00-\u9fff]/);
  assert.match(data.metadata.categories.providers.title.ru, /[А-Яа-яЁё]/);
  assert.match(data.metadata.categories.providers.title.zh, /[\u4e00-\u9fff]/);
  assert.equal(data.plugins[0].name, '@ailirag/dsh-antigravity-acp');
  assert.match(data.plugins[0].description.ru, /[А-Яа-яЁё]/);
  assert.match(data.plugins[0].description.zh, /[\u4e00-\u9fff]/);
  assert.ok(Array.isArray(data.plugins[0].versions) && data.plugins[0].versions.length > 0);
  for (const v of data.plugins[0].versions) {
    assert.match(v.version, /^\d+\.\d+\.\d+$/);
    assert.equal(v.source.type, 'git');
    assert.match(v.source.commit, /^[a-f0-9]{40}$/);
  }
});
