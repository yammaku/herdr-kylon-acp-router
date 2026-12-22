import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectProviderFromInfo,
  resolveAgyTranscriptPath,
  parseClaudeConversationText,
  parseAgyConversationFile,
  parseCodexConversationText,
  buildContextHandoffPack,
  formatLazyHandoffPrompt,
  checkSessionBusyForSwitch,
} from '../src/context-handoff.mjs';
import { isNoFirstDialog, handleBlockedCardInteraction } from '../src/blocked-dialog.mjs';
import { loadConfig, resolveRoute } from '../src/config.mjs';
import {
  handleShortcut,
  forwardToChief,
  parseSwitchArgs,
  buildSpawnArgvForSwitch,
  buildSwitchCardSpec,
  parseSwitchCardInteraction,
  handleSwitchCardInteraction,
} from '../src/router.mjs';
import { compileKylonCard } from '../src/ui-cards.mjs';
import { createTurnStateStore } from '../src/turn-state.mjs';
import { createWatchStore } from '../src/watch-store.mjs';
import { createWatermarkStore } from '../src/watermark-store.mjs';

test('parseClaudeConversationText inherits latest isCompactSummary, strips noise, and supports delta mode', () => {
  const giantImageLine = JSON.stringify({
    type: 'user',
    timestamp: '2026-12-07T10:09:00.000Z',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', content: 'A'.repeat(150_000) }],
    },
  });
  const lines = [
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-07T09:00:00.000Z',
      message: { role: 'user', content: 'Very old turn before compaction' },
    }),
    JSON.stringify({
      type: 'user',
      isCompactSummary: true,
      timestamp: '2026-12-07T10:00:00.000Z',
      message: {
        role: 'user',
        content:
          'This session is being continued from a previous conversation that ran out of context.\n<system-reminder>secret</system-reminder>\nSummary:\n1. Working on PR #586 mobile header fix.',
      },
    }),
    JSON.stringify({
      type: 'user',
      isMeta: true,
      timestamp: '2026-12-07T10:01:00.000Z',
      message: { role: 'user', content: 'Internal meta prompt' },
    }),
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-07T10:05:00.000Z',
      message: {
        role: 'user',
        content: '<system-reminder>hook</system-reminder>请把 PR #586 的单测也补一下',
      },
    }),
    giantImageLine,
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-07T10:06:00.000Z',
      message: {
        id: 'msg_1',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'private chain of thought must never leak' },
          { type: 'tool_use', name: 'Edit', input: { file_path: 'src/header.tsx' } },
          { type: 'text', text: '已修改 src/header.tsx 并补齐单测，全部通过。' },
        ],
      },
    }),
    JSON.stringify({
      type: 'attachment',
      timestamp: '2026-12-07T10:10:00.000Z',
      attachment: { type: 'queued_command', prompt: '顺手把 lint 也跑一下' },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-07T10:11:00.000Z',
      message: {
        id: 'msg_2',
        role: 'assistant',
        content: [{ type: 'text', text: 'lint 全绿，随时可以合并。' }],
      },
    }),
  ].join('\n');

  const full = parseClaudeConversationText(lines);
  assert.match(full.compactionSummary, /PR #586 mobile header fix/);
  assert.doesNotMatch(full.compactionSummary, /<system-reminder>/);
  assert.equal(full.turns.length, 4);
  assert.equal(full.turns[0].text, '请把 PR #586 的单测也补一下');
  assert.equal(full.turns[1].text, '已修改 src/header.tsx 并补齐单测，全部通过。');
  assert.deepEqual(full.turns[1].tools, ['Edit(src/header.tsx)']);
  assert.doesNotMatch(JSON.stringify(full), /private chain of thought|Internal meta prompt|Very old turn/);

  // Delta mode since 10:08Z returns only the post-10:08 turns and omits compactionSummary
  const delta = parseClaudeConversationText(lines, {
    sinceTimestampMs: Date.parse('2026-12-07T10:08:00.000Z'),
  });
  assert.equal(delta.compactionSummary, '');
  assert.equal(delta.turns.length, 2);
  assert.equal(delta.turns[0].text, '顺手把 lint 也跑一下');
  assert.equal(delta.turns[1].text, 'lint 全绿，随时可以合并。');
});

test('parseAgyConversationFile reads untruncated CHECKPOINT from transcript_full.jsonl and merges tool steps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-handoff-test-'));
  try {
    const compactPath = join(dir, 'transcript.jsonl');
    const fullPath = join(dir, 'transcript_full.jsonl');

    const compactLines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-07T08:00:00Z',
        content: '<USER_REQUEST>\nold goal\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'CHECKPOINT',
        created_at: '2026-12-07T09:00:00Z',
        truncated_fields: ['content'],
        content: '# Resuming from a compaction\ntruncated...',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-07T09:01:00Z',
        content: 'server restart notice',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'USER_INPUT',
        created_at: '2026-12-07T09:05:00Z',
        content: '<USER_REQUEST>\n检查一下发布脚本\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-07T09:05:05Z',
        thinking: 'hidden reasoning',
        tool_calls: [{ name: 'read_file', args: { Path: '/repo/scripts/release.sh' } }],
      }),
      JSON.stringify({
        step_index: 5,
        type: 'GENERIC',
        created_at: '2026-12-07T09:05:06Z',
        content: 'huge raw file contents',
      }),
      JSON.stringify({
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-07T09:05:10Z',
        content: '脚本第 42 行少了一个引号，建议先补上再打 tag。',
      }),
    ];

    const fullLines = [...compactLines];
    fullLines[1] = JSON.stringify({
      step_index: 1,
      type: 'CHECKPOINT',
      created_at: '2026-12-07T09:00:00Z',
      content: '# Resuming from a compaction\nFULL CHECKPOINT: All 14 e2e tests green on branch release/v2.',
    });

    await writeFile(compactPath, compactLines.join('\n') + '\n', 'utf8');
    await writeFile(fullPath, fullLines.join('\n') + '\n', 'utf8');

    const parsed = await parseAgyConversationFile(compactPath);
    assert.match(parsed.compactionSummary, /FULL CHECKPOINT: All 14 e2e tests green/);
    assert.equal(parsed.turns.length, 2);
    assert.equal(parsed.turns[0].text, '检查一下发布脚本');
    assert.equal(parsed.turns[1].text, '脚本第 42 行少了一个引号，建议先补上再打 tag。');
    assert.deepEqual(parsed.turns[1].tools, ['read_file(/repo/scripts/release.sh)']);
    assert.doesNotMatch(JSON.stringify(parsed), /hidden reasoning|server restart notice|huge raw file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseCodexConversationText skips developer & AGENTS boilerplate and keeps real turns', () => {
  const raw = [
    JSON.stringify({ type: 'session_meta', payload: { cwd: '/repo' } }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-07T10:00:00Z',
      payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'System prompt' }] },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-07T10:00:01Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '# AGENTS.md instructions for /repo\nrules...' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-07T10:01:00Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '复审一下 diff' }],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-07T10:02:00Z',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '发现两处空指针风险。' }],
      },
    }),
  ].join('\n');

  const parsed = parseCodexConversationText(raw);
  assert.equal(parsed.turns.length, 2);
  assert.equal(parsed.turns[0].text, '复审一下 diff');
  assert.equal(parsed.turns[1].text, '发现两处空指针风险。');
});

test('buildContextHandoffPack enforces token budget, writes full archive, and flags deltaOverflow', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'handoff-pack-test-'));
  try {
    const claudeRoot = join(tmp, 'claude-projects');
    const cwd = '/tmp/demo-repo';
    const projDir = join(claudeRoot, '-tmp-demo-repo');
    await mkdir(projDir, { recursive: true });

    const sessionId = '11111111-2222-4333-8444-555555555555';
    const jsonlPath = join(projDir, `${sessionId}.jsonl`);
    const recs = [];
    for (let i = 1; i <= 8; i++) {
      recs.push(
        JSON.stringify({
          type: 'user',
          timestamp: `2026-12-07T10:0${i}:00.000Z`,
          message: { role: 'user', content: `Task step ${i}: ` + 'x'.repeat(900) },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: `2026-12-07T10:0${i}:30.000Z`,
          message: { id: `m_${i}`, role: 'assistant', content: [{ type: 'text', text: `Done step ${i}: ` + 'y'.repeat(900) }] },
        })
      );
    }
    await writeFile(jsonlPath, recs.join('\n') + '\n', 'utf8');

    const oldInfo = {
      name: 'chief-test',
      cwd,
      state: 'live',
      status: { app: 'claude-code', state: 'done' },
      argv: ['claude', '--resume', sessionId],
    };

    const fullPack = await buildContextHandoffPack({
      mode: 'full',
      oldTarget: 'chief-test',
      oldProvider: 'claude',
      toTarget: 'chief-test-agy',
      toProvider: 'agy',
      oldInfo,
      handoffDir: join(tmp, 'handoffs'),
      threadKey: 'thread123',
      maxChars: 6500,
      resolveOptions: { claudeProjectsRoot: claudeRoot },
      execGit: async (_cwd, args) => (args[0] === 'rev-parse' ? 'main' : ''),
    });

    assert.equal(fullPack.stats.sourceKind, 'claude_native_jsonl');
    assert.equal(fullPack.stats.totalTurns, 16);
    assert.ok(fullPack.stats.includedTurns < 16);
    assert.ok(fullPack.stats.omittedTurns > 0);
    assert.match(fullPack.handoffMarkdown, /Done step 8/);
    assert.match(fullPack.handoffMarkdown, /Omitted \d+ earlier turn/);
    const archiveText = await readFile(fullPack.archiveFile, 'utf8');
    assert.match(archiveText, /Task step 1/);
    assert.match(archiveText, /Done step 8/);

    // Delta mode with tiny cap triggers deltaOverflow
    const deltaPack = await buildContextHandoffPack({
      mode: 'delta',
      oldTarget: 'chief-test',
      oldProvider: 'claude',
      toTarget: 'chief-test-agy',
      toProvider: 'agy',
      oldInfo,
      sinceTimestampMs: Date.parse('2026-12-07T10:00:00.000Z'),
      handoffDir: join(tmp, 'handoffs'),
      threadKey: 'thread123',
      maxDeltaChars: 3500,
      resolveOptions: { claudeProjectsRoot: claudeRoot },
      execGit: async () => '',
    });
    assert.equal(deltaPack.stats.deltaOverflow, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('!switch end-to-end: preview, busy guard, agy->claude full handoff, lazy injection once, and claude->agy returning delta', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'switch-e2e-test-'));
  try {
    const configPath = join(tmp, 'routes.json');
    const handoffDir = join(tmp, 'handoffs');
    const agyBrainRoot = join(tmp, 'agy-brain');
    const claudeRoot = join(tmp, 'claude-projects');
    const repoDir = '/tmp/sandbox-repo';

    // Seed an existing Agy transcript
    const agyId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const agyLogDir = join(agyBrainRoot, agyId, '.system_generated', 'logs');
    await mkdir(agyLogDir, { recursive: true });
    await writeFile(
      join(agyLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-12-07T09:00:00Z',
          content: '<USER_REQUEST>\n在 demo-app 里加一个 priority 字段，记住代号 ALPHA-77。\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-07T09:01:00Z',
          content: '收到，已记住代号 ALPHA-77，准备改 schema。',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    await writeFile(
      configPath,
      JSON.stringify(
        {
          hcBin: 'hc',
          defaultMode: 'reply',
          spawnPresets: {
            agy: { label: 'Antigravity', cmd: ['agy', '--dangerously-skip-permissions'] },
            claude: { label: 'Claude Code', cmd: ['claude', '--dangerously-skip-permissions'] },
          },
          routes: [
            {
              id: 'sandbox-route',
              match: { roomId: 'room1', threadRootId: 'thread1' },
              target: 'pilot-agy',
              title: 'pilot-agy',
              mode: 'reply',
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    // Fake hc server state
    const terminals = new Map([
      [
        'pilot-agy',
        {
          address: 't1',
          name: 'pilot-agy',
          cwd: repoDir,
          state: 'live',
          status: { app: 'antigravity', state: 'done', msg: '收到，已记住代号 ALPHA-77' },
          argv: ['agy', '--resume', agyId],
          turn: 2,
          records: {},
        },
      ],
    ]);
    const sentPrompts = [];

    const fakeHc = {
      async list() {
        return Array.from(terminals.values());
      },
      async get(name) {
        const t = terminals.get(name);
        if (!t) throw new Error(`not found: ${name}`);
        return t;
      },
      async read(name) {
        const t = terminals.get(name);
        return { text: t?.screen || '' };
      },
      async run({ name, cwd, argv }) {
        terminals.set(name, {
          address: `t_${terminals.size + 1}`,
          name,
          cwd,
          argv,
          state: 'live',
          reported: true,
          status: { app: argv[0].includes('claude') ? 'claude-code' : 'antigravity', state: 'idle' },
          turn: 0,
          screen: '',
          records: {},
        });
        return { address: terminals.get(name).address };
      },
      async send(target, text) {
        sentPrompts.push({ target, text });
        const t = terminals.get(target);
        t.turn += 1;
        t.status = { ...t.status, state: 'done', msg: '已读取交接并继续。' };
        t.screen = `${text}\n\n已读取交接并继续（确认代号 ALPHA-77）。`;
        // Also append to Claude native JSONL if this is Claude
        const sidIdx = t.argv.indexOf('--session-id');
        if (sidIdx >= 0) {
          const sid = t.argv[sidIdx + 1];
          const projDir = join(claudeRoot, '-tmp-sandbox-repo');
          await mkdir(projDir, { recursive: true });
          const nowIso = new Date().toISOString();
          const fp = join(projDir, `${sid}.jsonl`);
          await writeFile(
            fp,
            [
              JSON.stringify({
                type: 'user',
                timestamp: nowIso,
                message: { role: 'user', content: text },
              }),
              JSON.stringify({
                type: 'assistant',
                timestamp: new Date(Date.now() + 500).toISOString(),
                message: {
                  id: `msg_${t.turn}`,
                  role: 'assistant',
                  content: [{ type: 'text', text: 'Claude 接棒完成，新增代号 BETA-99。' }],
                },
              }),
            ].join('\n') + '\n',
            'utf8'
          );
        }
        return { ok: true };
      },
      async wait() {
        return { reason: 'done' };
      },
    };

    const parsed = { roomId: 'room1', threadRootId: 'thread1', workspaceId: 'ws1' };
    const handoffOptions = {
      handoffDir,
      bootWaitMs: 50,
      resolveOptions: { agyBrainRoot, claudeProjectsRoot: claudeRoot },
      execGit: async (_cwd, args) => (args[0] === 'rev-parse' ? 'main' : ''),
    };

    // 1. Dry-run preview does not switch
    let config = await loadConfig(configPath);
    let route = resolveRoute(config, parsed);
    const previewReply = await handleShortcut('!switch preview', {
      route,
      config,
      hc: fakeHc,
      parsed,
      handoffOptions,
    });
    assert.match(previewReply, /交接预演完成/);
    assert.match(previewReply, /Antigravity 原生会话日志/);
    config = await loadConfig(configPath);
    assert.equal(resolveRoute(config, parsed).target, 'pilot-agy');

    // 2. Busy guard rejects when background record is active
    terminals.get('pilot-agy').records = { r1: { app: 'agy', state: 'working', title: 'run tests' } };
    const busyReply = await handleShortcut('!switch claude', {
      route: resolveRoute(config, parsed),
      config,
      hc: fakeHc,
      parsed,
      handoffOptions,
    });
    assert.match(busyReply, /后台任务在运行/);
    terminals.get('pilot-agy').records = {};

    // 3. Switch agy -> claude
    const switchReply = await handleShortcut('!switch claude', {
      route: resolveRoute(config, parsed),
      config,
      hc: fakeHc,
      parsed,
      handoffOptions,
    });
    assert.match(switchReply, /pilot-agy.*→.*pilot-claude/);
    assert.match(switchReply, /新会话全量交接/);

    config = await loadConfig(configPath);
    route = resolveRoute(config, parsed);
    assert.equal(route.target, 'pilot-claude');
    assert.equal(route.providerSessions.agy.target, 'pilot-agy');
    assert.equal(route.pendingHandoff.mode, 'full');
    assert.equal(route.pendingHandoff.toTarget, 'pilot-claude');

    const handoffFileText = await readFile(route.pendingHandoff.handoffFile, 'utf8');
    assert.match(handoffFileText, /ALPHA-77/);

    // 4. First message to Claude injects compact lazy pointer, then clears pendingHandoff
    const stateStore = createTurnStateStore(join(tmp, 'state'));
    const watchStore = createWatchStore(join(tmp, 'watch'));
    const watermarkStore = createWatermarkStore(join(tmp, 'wm'));

    const turn1 = await forwardToChief({
      userText: '请确认你记得刚才的代号',
      parsed,
      route,
      config,
      hc: fakeHc,
      stateStore,
      watchStore,
      watermarkStore,
    });
    assert.equal(sentPrompts.length, 1);
    assert.match(sentPrompts[0].text, /\[Context Handoff \(full context handoff\)/);
    assert.match(sentPrompts[0].text, /\[Current User Request\]\n请确认你记得刚才的代号/);
    assert.ok(turn1.text.length > 0);

    // Reload route: pendingHandoff must be cleared now!
    config = await loadConfig(configPath);
    route = resolveRoute(config, parsed);
    assert.equal(route.pendingHandoff, null);

    // Second message does NOT re-inject handoff header
    await forwardToChief({
      userText: '继续第二步',
      parsed,
      route,
      config,
      hc: fakeHc,
      stateStore,
      watchStore,
      watermarkStore,
    });
    assert.equal(sentPrompts.length, 2);
    assert.equal(sentPrompts[1].text, '继续第二步');

    // 5. Switch BACK claude -> agy reuses parked pilot-agy with returning-provider delta!
    const switchBackReply = await handleShortcut('!switch agy', {
      route,
      config,
      hc: fakeHc,
      parsed,
      handoffOptions,
    });
    assert.match(switchBackReply, /pilot-claude.*→.*pilot-agy/);
    assert.match(switchBackReply, /增量切回已停泊会话/);

    config = await loadConfig(configPath);
    route = resolveRoute(config, parsed);
    assert.equal(route.target, 'pilot-agy');
    assert.equal(route.pendingHandoff.mode, 'delta');
    const deltaFileText = await readFile(route.pendingHandoff.handoffFile, 'utf8');
    assert.match(deltaFileText, /BETA-99/);
    assert.doesNotMatch(deltaFileText, /ALPHA-77/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('parseSwitchArgs and checkSessionBusyForSwitch handle aliases and flags cleanly', () => {
  assert.deepEqual(
    parseSwitchArgs(['gemini', '--model', 'gemini-4-neon-xhigh', '--effort', 'high', '--perm', 'plan', '--fresh', '--force']),
    {
      targetArg: 'gemini',
      model: 'gemini-4-neon-xhigh',
      effort: 'high',
      permission: 'plan',
      preview: false,
      fresh: true,
      force: true,
    }
  );
  assert.equal(detectProviderFromInfo({ status: { app: 'claude-code' } }), 'claude');
  assert.equal(detectProviderFromInfo({ status: { app: 'antigravity' } }), 'agy');
  assert.equal(detectProviderFromInfo({ argv: ['/usr/local/bin/codex'] }), 'codex');

  // Verify buildSpawnArgvForSwitch translates effort and permission cleanly across all 3 CLIs
  const claudePlan = buildSpawnArgvForSwitch({
    preset: { cmd: ['claude', '--dangerously-skip-permissions'] },
    toProvider: 'claude',
    toTarget: 'chief-claude',
    model: 'claude-fable-5-2',
    effort: 'xhigh',
    permission: 'plan',
  });
  assert.equal(claudePlan.argv.includes('--dangerously-skip-permissions'), false);
  assert.ok(claudePlan.argv.includes('--permission-mode') && claudePlan.argv.includes('plan'));
  assert.ok(claudePlan.argv.includes('--effort') && claudePlan.argv.includes('xhigh'));
  assert.ok(claudePlan.argv.includes('--model') && claudePlan.argv.includes('claude-fable-5-2'));

  const agyAsk = buildSpawnArgvForSwitch({
    preset: { cmd: ['agy', '--dangerously-skip-permissions'] },
    toProvider: 'agy',
    toTarget: 'chief-agy',
    effort: 'medium',
    permission: 'ask',
  });
  assert.equal(agyAsk.argv.includes('--dangerously-skip-permissions'), false);
  assert.ok(agyAsk.argv.includes('--effort') && agyAsk.argv.includes('medium'));

  const codexBypass = buildSpawnArgvForSwitch({
    preset: { cmd: ['codex'] },
    toProvider: 'codex',
    toTarget: 'chief-codex',
    effort: 'high',
    permission: 'bypass',
  });
  assert.ok(codexBypass.argv.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(codexBypass.argv.includes('--no-daemon'));
  assert.ok(codexBypass.argv.includes('model_reasoning_effort="high"'));

  const idleCheck = checkSessionBusyForSwitch({ status: { state: 'done' }, records: {} });
  assert.equal(idleCheck.busy, false);

  const bgCheck = checkSessionBusyForSwitch({
    status: { state: 'done' },
    records: { b1: { state: 'working', title: 'Watch room' } },
  });
  assert.equal(bgCheck.busy, true);
  assert.equal(bgCheck.reason, 'background_records');

  const promptText = formatLazyHandoffPrompt({
    pendingHandoff: {
      mode: 'delta',
      fromTarget: 'chief2-claude',
      fromProvider: 'claude',
      toTarget: 'chief2',
      toProvider: 'agy',
      handoffFile: '/tmp/h.md',
      archiveFile: '/tmp/a.md',
      stats: { sourceKind: 'claude_native_jsonl', includedTurns: 2, totalTurns: 2 },
    },
    userPrompt: '继续',
  });
  assert.match(promptText, /returning-provider delta/);
  assert.match(promptText, /\/tmp\/h\.md/);
});

test('!switch bare command emits native multi-field card and handleSwitchCardInteraction executes confirm/preview/cancel', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'switch-card-test-'));
  try {
    const configPath = join(tmp, 'routes.json');
    const handoffDir = join(tmp, 'handoffs');
    await writeFile(
      configPath,
      JSON.stringify(
        {
          hcBin: 'hc',
          defaultMode: 'reply',
          spawnPresets: {
            agy: { label: 'Antigravity', cmd: ['agy', '--dangerously-skip-permissions'] },
            claude: { label: 'Claude Code', cmd: ['claude', '--dangerously-skip-permissions'] },
            codex: { label: 'Codex', cmd: ['codex'] },
          },
          routes: [
            {
              id: 'card-route',
              match: { roomId: 'r1', threadRootId: 'thr1' },
              target: 'chief-agy',
              title: 'chief-agy',
              mode: 'reply',
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    const terminals = new Map([
      [
        'chief-agy',
        {
          address: 't1',
          name: 'chief-agy',
          cwd: '/tmp/demo',
          state: 'live',
          status: { app: 'antigravity', state: 'done' },
          argv: ['agy'],
          turn: 1,
          records: {},
        },
      ],
    ]);
    const spawned = [];
    const fakeHc = {
      async list() {
        return Array.from(terminals.values());
      },
      async get(name) {
        const t = terminals.get(name);
        if (!t) throw new Error(`missing ${name}`);
        return t;
      },
      async read() {
        return { text: 'prior screen output' };
      },
      async run({ name, cwd, argv }) {
        spawned.push({ name, cwd, argv });
        terminals.set(name, {
          address: 't2',
          name,
          cwd,
          argv,
          state: 'live',
          reported: true,
          status: { app: 'claude-code', state: 'idle' },
          turn: 0,
          records: {},
        });
        return { address: 't2' };
      },
    };

    const parsed = { roomId: 'r1', threadRootId: 'thr1', workspaceId: 'ws1' };
    let config = await loadConfig(configPath);
    let route = resolveRoute(config, parsed);

    // 1. Bare `!switch` returns `{ text, cardSpec }` and compiles cleanly via compileKylonCard
    const bareRes = await handleShortcut('!switch', {
      route,
      config,
      hc: fakeHc,
      parsed,
    });
    assert.equal(typeof bareRes, 'object');
    assert.ok(bareRes.cardSpec);
    const compiled = compileKylonCard(bareRes.cardSpec);
    assert.equal(compiled.blocks[0].type, 'markdown');
    assert.equal(compiled.blocks.length, 1);
    assert.equal(compiled.actions.length, 4); // 3 provider modal buttons + preview
    // Alternate provider (claude) should be ordered before current provider (agy)
    assert.equal(compiled.actions[0].actionId, 'switch_provider_claude');
    assert.equal(compiled.actions[0].input.presentation, 'modal');
    assert.deepEqual(
      compiled.actions[0].input.fields.map((f) => f.fieldId),
      ['switch_claude_model', 'switch_claude_effort', 'switch_claude_perm', 'switch_claude_mode']
    );
    assert.deepEqual(
      compiled.actions[0].input.fields[0].options.map((o) => o.value),
      ['opus', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5']
    );
    assert.deepEqual(
      compiled.actions[0].input.fields[1].options.map((o) => o.value),
      ['default', 'low', 'medium', 'high', 'xhigh', 'max']
    );
    assert.equal(compiled.actions[3].actionId, 'switch_preview');

    // 2. Cancel click (legacy compatibility) keeps current session untouched
    const cancelRes = await handleSwitchCardInteraction(
      `UI card summary: ${compiled.fallbackText}\nInteraction: Owner clicked "暂不切换"`,
      { route, config, hc: fakeHc, parsed }
    );
    assert.match(cancelRes, /已取消模型切换/);

    // 3. Preview click runs dry-run preview without spawning
    const previewRes = await handleSwitchCardInteraction(
      `UI card summary: ${compiled.fallbackText}\nInteraction: Owner clicked "仅预演交接质量"`,
      {
        route,
        config,
        hc: fakeHc,
        parsed,
        handoffOptions: { handoffDir, execGit: async () => '' },
      }
    );
    assert.match(previewRes, /交接预演完成/);
    assert.equal(spawned.length, 0);

    // 4. Per-provider modal confirm click parses model, effort, perm, mode and spawns with exact CLI flags!
    const confirmInteraction =
      `UI card summary: ${compiled.fallbackText}\n` +
      'Interaction: Owner clicked "Claude Code"; switch_claude_model="claude-fable-5-2", switch_claude_effort="high", switch_claude_perm="plan", switch_claude_mode="fresh"';
    const parsedSub = parseSwitchCardInteraction(confirmInteraction);
    assert.equal(parsedSub.action, 'confirm');
    assert.equal(parsedSub.provider, 'claude');
    assert.equal(parsedSub.effort, 'high');
    assert.equal(parsedSub.permission, 'plan');
    assert.equal(parsedSub.mode, 'fresh');
    assert.equal(parsedSub.model, 'claude-fable-5-2');

    // Legacy single-form switch card interaction remains backwards-compatible
    const legacyParsed = parseSwitchCardInteraction(
      `UI card summary: ${compiled.fallbackText}\n` +
        'Interaction: Owner clicked "确认切换模型"; switch_provider="claude", switch_effort="high", switch_perm="plan", switch_mode="fresh", switch_model="claude-fable-5-2"'
    );
    assert.deepEqual(legacyParsed, parsedSub);

    const confirmRes = await handleSwitchCardInteraction(confirmInteraction, {
      route,
      config,
      hc: fakeHc,
      parsed,
      handoffOptions: { handoffDir, bootWaitMs: 30, execGit: async () => '' },
    });
    assert.match(confirmRes, /chief-agy.*→.*chief-claude/);
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].argv.includes('--model') && spawned[0].argv.includes('claude-fable-5-2'));
    assert.ok(spawned[0].argv.includes('--effort') && spawned[0].argv.includes('high'));
    assert.ok(spawned[0].argv.includes('--permission-mode') && spawned[0].argv.includes('plan'));
    assert.equal(spawned[0].argv.includes('--dangerously-skip-permissions'), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('isNoFirstDialog swaps approve/deny keys for Claude folder-trust dialogs and resolveAgyTranscriptPath rejects older unrelated logs', async () => {
  const trustScreen = [
    ' Quick safety check: Is this a project you created or one you trust?',
    ' ❯ No, exit',
    '   Yes, I trust this folder',
  ].join('\n');
  assert.equal(isNoFirstDialog(trustScreen), true);
  assert.equal(isNoFirstDialog(' ❯ Yes, allow\n   No'), false);

  const sentKeys = [];
  const fakeHc = {
    async get() {
      return { state: 'live', status: { state: 'blocked', kind: 'permission', msg: 'trust this folder' } };
    },
    async read() {
      return { text: trustScreen };
    },
    async keys(_t, ks) {
      sentKeys.push(ks);
    },
  };
  await handleBlockedCardInteraction('Interaction:\n请处理终端确认弹窗\n允许执行（发送 Yes）', {
    route: { target: 'sw-claude' },
    hc: fakeHc,
  });
  assert.deepEqual(sentKeys, [['down', 'enter']]);

  // Verify resolveAgyTranscriptPath rejects an older conversation whose line 0 predates created_ms
  const tmp = await mkdtemp(join(tmpdir(), 'agy-resolve-guard-'));
  try {
    const oldUuid = '22222222-3333-4444-8555-666666666666';
    const logDir = join(tmp, oldUuid, '.system_generated', 'logs');
    await mkdir(logDir, { recursive: true });
    await writeFile(
      join(logDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-06T00:00:00Z',
        content: '<USER_REQUEST>unrelated older chat</USER_REQUEST>',
      }) + '\n',
      'utf8'
    );
    const matched = await resolveAgyTranscriptPath(
      {
        cwd: '/tmp/foo',
        created_ms: Date.parse('2026-12-07T10:00:00Z'),
        status_ms: Date.now(),
        argv: ['agy', '-i', 'brand new task'],
      },
      { brainRoot: tmp }
    );
    assert.equal(matched, null);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
