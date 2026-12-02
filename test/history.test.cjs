'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  resolveExecutable,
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
  assert.match(info('antigravity-acp', 'gemini-4-hydrogen-xhigh').name, /Hydrogen \u00b7 Extra/);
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

test('resolveExecutable validates config.exe and falls back cleanly on missing binary', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-resolve-'));
  const fakeExe = path.join(tmp, 'agy-test.exe');
  fs.writeFileSync(fakeExe, 'stub');
  try {
    assert.equal(resolveExecutable({ exe: fakeExe }), fakeExe);
    assert.equal(resolveExecutable({}, { AGY_ACP_EXE: fakeExe }, 'linux'), fakeExe);
    assert.throws(() => resolveExecutable({ exe: 'relative/agy' }), /must be absolute/);
    assert.throws(() => resolveExecutable({ exe: path.join(tmp, 'missing.exe') }), /not found/);
    assert.throws(() => resolveExecutable({}, {}, 'linux'), /Antigravity CLI \(agy\) not found/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

