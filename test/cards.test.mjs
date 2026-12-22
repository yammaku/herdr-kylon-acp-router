import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  parseNewArgs,
  normalizeSessionName,
  buildProviderLaunchArgv,
  buildNewSessionCardSpec,
  buildHandoverCardSpec,
  buildThreadMenuCardSpec,
  parseNewSessionCardInteraction,
  parseHandoverCardInteraction,
  parseThreadMenuCardInteraction,
  renderProjectLobby,
  forwardToChief,
  handleLobbyCardInteraction,
  buildQuickMountCardSpec,
} from '../src/router.mjs';
import { compileKylonCard } from '../src/ui-cards.mjs';
import { createAcpServer } from '../src/acp-server.mjs';
import { loadConfig, resolveRoute } from '../src/config.mjs';
import { createWatchStore } from '../src/watch-store.mjs';
import { createWatermarkStore } from '../src/watermark-store.mjs';
import { processWatchTicket, scanBoundSessionsForAsyncWakeups, splitNotifyChunks } from '../bin/herdr-watchd.mjs';
import { stripTrailingChrome, extractNewReply } from '../src/reply-extractor.mjs';

function collectAllFieldIds(compiled) {
  const ids = [];
  for (const b of compiled.blocks || []) {
    if (b?.type === 'field_group' && Array.isArray(b.fields)) {
      for (const f of b.fields) {
        if (f?.fieldId) ids.push(f.fieldId);
      }
    }
  }
  for (const a of compiled.actions || []) {
    if (a?.input && Array.isArray(a.input.fields)) {
      for (const f of a.input.fields) {
        if (f?.fieldId) ids.push(f.fieldId);
      }
    }
  }
  return ids;
}

function createJsonRpcHarness(serverOptions) {
  const input = new PassThrough();
  const output = new PassThrough();
  const received = [];
  let buf = '';
  output.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) received.push(JSON.parse(line));
    }
  });
  const server = createAcpServer({
    input,
    output,
    logger: () => {},
    ...serverOptions,
  });
  const rl = server.start();

  const sendReq = async (obj) => {
    const startLen = received.length;
    input.write(JSON.stringify(obj) + '\n');
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 10));
      const resp = received.slice(startLen).find((m) => m.id === obj.id);
      if (resp) {
        return {
          resp,
          notifications: received.slice(startLen).filter((m) => m.id === undefined),
        };
      }
    }
    throw new Error(`Timeout id=${obj.id}`);
  };

  return {
    sendReq,
    close() {
      rl.close();
      input.end();
    },
  };
}

test('parseNewArgs & buildProviderLaunchArgv translate --model, --effort, --perm identically across agy, claude, codex', () => {
  const presets = {
    agy: { label: 'Antigravity', cmd: ['agy', '--dangerously-skip-permissions'], taskPositional: true },
    claude: { label: 'Claude Code', cmd: ['claude', '--dangerously-skip-permissions'], taskPositional: true },
    codex: { label: 'Codex', cmd: ['codex', '--full-auto'], taskPositional: true },
  };

  const parsed = parseNewArgs(
    ['chief5', 'claude', '--model', 'claude-sonnet-4-5', '--effort=high', '--perm', 'plan', '审查', 'PR', '#42'],
    presets,
    'agy'
  );
  assert.deepEqual(parsed, {
    sessionName: 'chief5',
    presetKey: 'claude',
    model: 'claude-sonnet-4-5',
    effort: 'high',
    permission: 'plan',
    initialTask: '审查 PR #42',
  });

  const claudeArgv = buildProviderLaunchArgv({
    preset: presets.claude,
    toProvider: 'claude',
    model: parsed.model,
    effort: parsed.effort,
    permission: parsed.permission,
    initialTask: parsed.initialTask,
  }).argv;
  assert.deepEqual(claudeArgv, [
    'claude',
    '--permission-mode',
    'plan',
    '--model',
    'claude-sonnet-4-5',
    '--effort',
    'high',
    '审查 PR #42',
  ]);

  const codexArgv = buildProviderLaunchArgv({
    preset: presets.codex,
    toProvider: 'codex',
    effort: 'xhigh',
    permission: 'bypass',
    initialTask: '修单测',
  }).argv;
  assert.deepEqual(codexArgv, [
    'codex',
    '--dangerously-bypass-approvals-and-sandbox',
    '-c',
    'model_reasoning_effort="xhigh"',
    '修单测',
  ]);

  const agyArgv = buildProviderLaunchArgv({
    preset: presets.agy,
    toProvider: 'agy',
    effort: 'medium',
    permission: 'edits',
  }).argv;
  assert.deepEqual(agyArgv, ['agy', '--mode', 'accept-edits', '--effort', 'medium']);

  // Card defaults resolve Antigravity model+effort directly into `gemini-4-neon-xhigh` and clamp unsupported Carbon effort
  const agyNeonXhigh = buildProviderLaunchArgv({
    preset: presets.agy,
    toProvider: 'agy',
    effort: 'xhigh',
    permission: 'bypass',
    useDefaultModel: true,
  }).argv;
  assert.deepEqual(agyNeonXhigh, ['agy', '--dangerously-skip-permissions', '--model', 'gemini-4-neon-xhigh']);

  const agyCarbonClamped = buildProviderLaunchArgv({
    preset: presets.agy,
    toProvider: 'agy',
    model: 'gemini-4-carbon',
    effort: 'xhigh',
    useDefaultModel: true,
  }).argv;
  assert.deepEqual(agyCarbonClamped, ['agy', '--dangerously-skip-permissions', '--model', 'gemini-4-carbon-high']);

  // Claude card default uses the `opus` alias (resolving to latest Opus 5.6) while allowing explicit fallback pins
  const claudeCardDefault = buildProviderLaunchArgv({
    preset: presets.claude,
    toProvider: 'claude',
    effort: 'high',
    useDefaultModel: true,
  }).argv;
  assert.deepEqual(claudeCardDefault, ['claude', '--dangerously-skip-permissions', '--model', 'opus', '--effort', 'high']);

  const claudeFallback55 = buildProviderLaunchArgv({
    preset: presets.claude,
    toProvider: 'claude',
    model: 'claude-opus-5-5',
    useDefaultModel: true,
  }).argv;
  assert.deepEqual(claudeFallback55, ['claude', '--dangerously-skip-permissions', '--model', 'claude-opus-5-5']);

  // Session name auto-normalization handles iOS auto-caps, spaces, punctuation, and pure CJK
  assert.equal(normalizeSessionName('Performance-chief'), 'performance-chief');
  assert.equal(normalizeSessionName('  Performance Chief / v2  '), 'performance-chief-v2');
  assert.equal(normalizeSessionName('性能优化'), '');
  assert.equal(normalizeSessionName(''), '');
});

test('!new card, Lobby "新建 Chief" modal (0 and 2 unbound sessions), and card parsers enforce unique fieldIds and strict Interaction slicing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-new-card-'));
  const cfgPath = join(dir, 'routes.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      hcBin: 'mock-hc',
      herdrAppBin: false,
      defaultMode: 'reply',
      allowedUserIds: ['user_owner'],
      spawnPresets: {
        agy: { label: 'Antigravity', cmd: ['agy', '--dangerously-skip-permissions'], taskPositional: true },
        claude: { label: 'Claude Code', cmd: ['claude', '--dangerously-skip-permissions'], taskPositional: true },
        codex: { label: 'Codex', cmd: ['codex', '--full-auto'], taskPositional: true },
      },
      projects: [
        {
          roomId: 'room_project',
          roomName: 'project-coding',
          repoPath: '/tmp/demo-repo',
          defaultPreset: 'agy',
          herdrSpaceId: 'sp_demo_project_123',
        },
      ],
      routes: [
        {
          id: 'r1',
          match: { roomId: 'room_project', roomName: 'project-coding', threadRootId: 'thr_c1' },
          target: 'chief1',
          title: 'chief1 — Demo',
        },
      ],
    }),
    'utf8'
  );

  const runCalls = [];
  let liveTerminals = [{ name: 'chief1', state: 'live', cwd: '/tmp/demo-repo', agent: 'antigravity', status: 'idle' }];
  const mockHc = {
    async list() {
      return liveTerminals;
    },
    async get(target) {
      const hit = liveTerminals.find((t) => t.name === target);
      if (!hit) throw new Error('not found');
      return { ...hit, status: { state: hit.status, app: hit.agent } };
    },
    async run(opts) {
      runCalls.push(opts);
      liveTerminals.push({ name: opts.name, state: 'live', cwd: opts.cwd, agent: 'claude-code', status: 'idle' });
      return { ok: true };
    },
    async setLabels() {},
  };

  const createdThreads = [];
  const postedThreadNotes = [];
  const mockThreads = {
    async createSessionThread(opts) {
      const threadRootId = `thr_${opts.target}`;
      createdThreads.push({ threadRootId, ...opts });
      return { threadRootId, title: opts.title };
    },
    async postThreadNote(note) {
      postedThreadNotes.push(note);
    },
  };

  const publishedUi = [];
  const harness = createJsonRpcHarness({
    configPath: cfgPath,
    hcClientFactory: () => mockHc,
    threadsClientFactory: () => mockThreads,
    richUiPublisher: async (payload) => {
      publishedUi.push(payload);
      return { htmlPublished: 0, cardsPublished: payload.cardSpecs.length, warnings: [] };
    },
  });

  try {
    await harness.sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    const sess = await harness.sendReq({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });
    const sid = sess.resp.result.sessionId;

    // 1. Bare `!new` in Project Room emits 3-provider picker card with per-provider modals in Provider->Model->Effort->Perm->Name->Task order
    const newCardRes = await harness.sendReq({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_new_1\n[User Request]\nAuthor: Owner (human, `user_owner`)\n!new',
        }],
      },
    });
    assert.match(newCardRes.notifications[0].params.update.content.text, /请在下方卡片/);
    assert.equal(publishedUi.length, 1);
    const compiledNew = compileKylonCard(publishedUi[0].cardSpecs[0]);
    assert.equal(compiledNew.actions.length, 3);
    assert.deepEqual(
      compiledNew.actions.map((a) => a.actionId),
      ['new_provider_agy', 'new_provider_claude', 'new_provider_codex']
    );
    const newIds = collectAllFieldIds(compiledNew);
    assert.equal(new Set(newIds).size, newIds.length);
    assert.deepEqual(
      compiledNew.actions[0].input.fields.map((f) => f.fieldId),
      ['new_agy_model', 'new_agy_effort', 'new_agy_perm', 'new_agy_name']
    );
    const claudeModelOptions = compiledNew.actions[1].input.fields[0].options.map((o) => o.value);
    assert.deepEqual(claudeModelOptions, ['opus', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5']);
    const claudeEffortOptions = compiledNew.actions[1].input.fields[1].options.map((o) => o.value);
    assert.deepEqual(claudeEffortOptions, ['default', 'low', 'medium', 'high', 'xhigh', 'max']);

    // 2. Submitting Antigravity modal with uppercase `Performance-chief`, `xhigh`, `bypass`, and omitted model auto-normalizes name & picks `gemini-4-neon-xhigh`
    const submitNewAgy = await harness.sendReq({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text:
            '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_new_2\n[User Request]\nAuthor: Owner (human, `user_owner`)\n' +
            'UI card summary: 在 project-coding 新建本机 Chief 会话：先选平台（Antigravity (Gemini) / Claude Code / Codex）。\n' +
            'Interaction: Owner clicked "Antigravity (Gemini)"; new_agy_effort="xhigh", new_agy_perm="bypass", new_agy_name="Performance-chief", new_agy_task="第一行\\n第二行\\"引号\\""',
        }],
      },
    });
    assert.match(submitNewAgy.notifications[0].params.update.content.text, /已在本机拉起新会话 `performance-chief`/);
    assert.match(submitNewAgy.notifications[0].params.update.content.text, /gemini-4-neon-xhigh/);
    assert.match(submitNewAgy.notifications[0].params.update.content.text, /threads\/thr_performance-chief/);
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0].name, 'performance-chief');
    assert.equal(runCalls[0].keep, true);
    assert.equal(runCalls[0].labels['herdr.space'], 'sp_demo_project_123');
    assert.match(runCalls[0].labels['herdr.tab'], /^tb[a-f0-9]{32}$/);
    assert.deepEqual(runCalls[0].argv, [
      'agy',
      '--dangerously-skip-permissions',
      '--model',
      'gemini-4-neon-xhigh',
      '第一行\n第二行"引号"',
    ]);
    assert.equal(createdThreads[0].title, 'Performance-chief — project-coding');
    // Verify initial task posted opening working-status note inside the new Thread AND registered a watch ticket
    assert.equal(postedThreadNotes.length, 1);
    assert.equal(postedThreadNotes[0].threadRootId, 'thr_performance-chief');
    assert.match(postedThreadNotes[0].text, /正在后台执行中/);
    assert.match(postedThreadNotes[0].text, /第一行/);
    const watchStore = createWatchStore();
    const watchTicket = await watchStore.read('performance-chief');
    assert.ok(watchTicket);
    assert.equal(watchTicket.threadRootId, 'thr_performance-chief');
    assert.ok(watchTicket.bootGraceUntilMs > Date.now());

    // Watch ticket during bootGraceUntilMs must NOT prematurely finish while CLI reports idle with empty delta
    const bootRes = await processWatchTicket(watchTicket, {
      watchStore,
      stabilityMap: new Map(),
      hcClientFactory: () => ({
        async get() {
          return { state: 'live', turn: 0, status: { state: 'idle', msg: '' } };
        },
        async read() {
          return { text: '' };
        },
      }),
      notifyRunner: async () => {
        throw new Error('should not notify during boot grace');
      },
      logger: () => {},
      nowMs: Date.now(),
    });
    assert.equal(bootRes.action, 'booting');

    // Regression: raw unescaped ASCII quotes inside multiline Kylon Interaction textarea must NOT truncate the prompt!
    const rawQuotesInteraction =
      'UI card summary: 在 project-coding 新建本机 Chief 会话：先选平台（Antigravity (Gemini) / Claude Code / Codex）。\n' +
      'Interaction: Owner clicked "Antigravity (Gemini)"; new_agy_model="gemini-4-neon"; new_agy_effort="xhigh"; new_agy_perm="default"; new_agy_name="quote-test"; new_agy_task="第一段先读文档。\n\n第二段按"多火、多容易传播"排序，最后交给"各端上手"那个主题，结尾完整保留。"';
    const parsedRawQuotes = parseNewSessionCardInteraction(rawQuotesInteraction);
    assert.equal(parsedRawQuotes.sessionName, 'quote-test');
    assert.equal(
      parsedRawQuotes.initialTask,
      '第一段先读文档。\n\n第二段按"多火、多容易传播"排序，最后交给"各端上手"那个主题，结尾完整保留。'
    );

    // 3. Project Lobby with 0 unbound sessions directly shows the 3 provider modal buttons!
    const lobbyZero = await harness.sendReq({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_lobby_0\n[User Request]\nAuthor: Owner (human, `user_owner`)\n!sessions',
        }],
      },
    });
    assert.match(lobbyZero.notifications[0].params.update.content.text, /新建 Chief/);
    assert.equal(publishedUi.length, 2);
    const compiledLobbyZero = compileKylonCard(publishedUi[1].cardSpecs[0]);
    assert.equal(compiledLobbyZero.actions.length, 3);
    assert.equal(compiledLobbyZero.actions[0].actionId, 'lobby_provider_agy');
    assert.equal(compiledLobbyZero.actions[0].input.presentation, 'modal');
    const zeroIds = collectAllFieldIds(compiledLobbyZero);
    assert.equal(new Set(zeroIds).size, zeroIds.length);

    // 4. Submitting Lobby Codex modal with pure Chinese name auto-allocates `chief2` & keeps Chinese title + default GPT-6.3-Astra
    const submitModal = await harness.sendReq({
      jsonrpc: '2.0',
      id: 6,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text:
            '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_lobby_modal\n[User Request]\nAuthor: Owner (human, `user_owner`)\n' +
            'UI card summary: 项目大厅快捷入口（project-coding）：点选平台直接新建 Chief。\n' +
            'Interaction: Owner clicked "Codex"; lobby_codex_effort="xhigh", lobby_codex_perm="bypass", lobby_codex_name="性能优化"',
        }],
      },
    });
    assert.match(submitModal.notifications[0].params.update.content.text, /已在本机拉起新会话 `chief2`/);
    assert.equal(runCalls.length, 2);
    assert.deepEqual(runCalls[1].argv, [
      'codex',
      '--dangerously-bypass-approvals-and-sandbox',
      '--model',
      'gpt-6.3-astra',
      '-c',
      'model_reasoning_effort="xhigh"',
    ]);
    assert.equal(createdThreads[1].title, '性能优化 (chief2) — project-coding');
    // Standard modal without initial task posts a clean ready-to-chat prompt inside the new thread
    assert.equal(postedThreadNotes.length, 2);
    assert.equal(postedThreadNotes[1].threadRootId, 'thr_chief2');
    assert.match(postedThreadNotes[1].text, /请直接在下方输入框发送你的第一个任务/);

    // 5. Lobby with 2 unbound sessions keeps open_session_target AND clicking "新建 Chief" opens the 3-provider picker card!
    liveTerminals.push(
      { name: 'unbound1', state: 'live', cwd: '/tmp/demo-repo', agent: 'antigravity', status: 'idle' },
      { name: 'unbound2', state: 'live', cwd: '/tmp/demo-repo', agent: 'claude-code', status: 'idle' }
    );
    const cfgLatest = await loadConfig(cfgPath);
    const lobbyTwo = await renderProjectLobby({
      project: cfgLatest.projects[0],
      config: cfgLatest,
      hc: mockHc,
      parsed: { workspaceId: 'ws1', roomId: 'room_project', roomName: 'project-coding' },
    });
    const compiledLobbyTwo = compileKylonCard(lobbyTwo.cardSpec);
    const twoIds = collectAllFieldIds(compiledLobbyTwo);
    assert.equal(new Set(twoIds).size, twoIds.length);
    assert.ok(twoIds.includes('open_session_target'));
    assert.ok(compiledLobbyTwo.actions.some((a) => a.actionId === 'lobby_open_new_picker'));

    const openPickerRes = await harness.sendReq({
      jsonrpc: '2.0',
      id: 7,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text:
            '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_lobby_open_picker\n[User Request]\nAuthor: Owner (human, `user_owner`)\n' +
            'UI card summary: 选择要挂载到 project-coding 的本机会话，或直接点「新建 Chief」。\n' +
            'Interaction: Owner clicked "新建 Chief"',
        }],
      },
    });
    assert.match(openPickerRes.notifications[0].params.update.content.text, /先在下方卡片选择模型平台/);
    assert.equal(publishedUi.length, 3);
    assert.equal(compileKylonCard(publishedUi[2].cardSpecs[0]).actions[0].actionId, 'new_provider_agy');

    // Cancel legacy `!new` card does not false-trigger when summary mentions both labels
    const cancelParsed = parseNewSessionCardInteraction(
      'UI card summary: 点「确认新建并启动」立刻拉起，点「暂不新建」保持现状。\nInteraction: Owner clicked "暂不新建"'
    );
    assert.deepEqual(cancelParsed, { action: 'cancel' });
  } finally {
    harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('!menu emits 4-button thread control card and routes switch, now, last, and stop through ACP server', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-menu-card-'));
  const cfgPath = join(dir, 'routes.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      hcBin: 'mock-hc',
      defaultMode: 'reply',
      tagReplies: true,
      allowedUserIds: ['user_owner'],
      spawnPresets: {
        agy: { label: 'Antigravity', cmd: ['agy', '--dangerously-skip-permissions'], taskPositional: true },
        claude: { label: 'Claude Code', cmd: ['claude', '--dangerously-skip-permissions'], taskPositional: true },
      },
      routes: [
        {
          id: 'r1',
          match: { roomId: 'room_project', threadRootId: 'thr_c1' },
          target: 'chief1',
          title: 'chief1 — Demo',
          mode: 'reply',
        },
      ],
    }),
    'utf8'
  );

  const interrupted = [];
  const sentPrompts = [];
  let screenText = '> 旧问题\n  最近一次完整答复内容。';
  const mockHc = {
    async get() {
      return { state: 'live', turn: 8, cwd: '/tmp/demo-repo', status: { state: 'done', app: 'antigravity', msg: '' } };
    },
    async read() {
      return { text: screenText };
    },
    async interrupt(target) {
      interrupted.push(target);
    },
    async send(target, text) {
      sentPrompts.push({ target, text });
      screenText += `\n> ${text}\n  已按插队指令完成处理。`;
      return { turn: 9, started: true, status: 'done', wait: { ended: true, reason: 'status', status: 'done', turn: 9 } };
    },
  };

  const publishedUi = [];
  const harness = createJsonRpcHarness({
    configPath: cfgPath,
    hcClientFactory: () => mockHc,
    feedbackFactory: () => ({
      async markWorking(c) { return c; },
      async markInterrupting(c) { return c; },
      async markDone() {},
      async clearWorking() {},
      startActiveQueueWatcher() { return { stop() {} }; },
    }),
    richUiPublisher: async (payload) => {
      publishedUi.push(payload);
      return { htmlPublished: 0, cardsPublished: payload.cardSpecs.length, warnings: [] };
    },
  });

  try {
    await harness.sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    const sess = await harness.sendReq({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });
    const sid = sess.resp.result.sessionId;

    // 1. `!menu` emits 4-button control card
    const menuRes = await harness.sendReq({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Thread root: thr_c1\n- Trigger message: m_menu_1\n[User Request]\nAuthor: Owner (human, `user_owner`)\n!menu',
        }],
      },
    });
    assert.match(menuRes.notifications[0].params.update.content.text, /shortcut|快捷控制/i);
    assert.equal(publishedUi.length, 1);
    const compiledMenu = compileKylonCard(publishedUi[0].cardSpecs[0]);
    assert.equal(compiledMenu.actions.length, 4);
    assert.equal(compiledMenu.actions[1].input.presentation, 'inline');
    assert.equal(compiledMenu.actions[3].confirm.confirmLabel, '确认停止');

    // 2. Clicking "切换底层模型" opens the native `!switch` card!
    const switchClick = await harness.sendReq({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text:
            '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Thread root: thr_c1\n- Trigger message: m_menu_2\n[User Request]\nAuthor: Owner (human, `user_owner`)\n' +
            'UI card summary: 当前线程会话快捷控制（chief1）。可选操作：切换底层模型、打断并插队新指令、拉取最新完整回复、停止当前轮次。\n' +
            'Interaction: Owner clicked "切换底层模型"',
        }],
      },
    });
    assert.match(switchClick.notifications[0].params.update.content.text, /当前线程活跃会话/);
    assert.equal(publishedUi.length, 2);
    assert.equal(compileKylonCard(publishedUi[1].cardSpecs[0]).actions[0].actionId, 'switch_provider_claude');

    // 3. Clicking "拉取最新完整回复" runs `!last`
    const lastClick = await harness.sendReq({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text:
            '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Thread root: thr_c1\n- Trigger message: m_menu_3\n[User Request]\nAuthor: Owner (human, `user_owner`)\n' +
            'UI card summary: 当前线程会话快捷控制（chief1）。\n' +
            'Interaction: Owner clicked "拉取最新完整回复"',
        }],
      },
    });
    assert.match(lastClick.notifications[0].params.update.content.text, /最近一次完整答复内容/);

    // 4. Clicking "打断并插队新指令" forwards `!now <prompt>` cleanly to Chief
    const nowClick = await harness.sendReq({
      jsonrpc: '2.0',
      id: 6,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text:
            '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Thread root: thr_c1\n- Trigger message: m_menu_4\n[User Request]\nAuthor: Owner (human, `user_owner`)\n' +
            'UI card summary: 当前线程会话快捷控制（chief1）。\n' +
            'Interaction: Owner clicked "打断并插队新指令"; menu_now_prompt="优先排查回归测试"',
        }],
      },
    });
    assert.equal(sentPrompts.length, 1);
    assert.equal(sentPrompts[0].text, '优先排查回归测试');
    assert.match(nowClick.notifications[0].params.update.content.text, /已按插队指令完成处理/);

    // 5. Clicking "停止当前轮次" sends `hc interrupt`
    const stopClick = await harness.sendReq({
      jsonrpc: '2.0',
      id: 7,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text:
            '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Thread root: thr_c1\n- Trigger message: m_menu_5\n[User Request]\nAuthor: Owner (human, `user_owner`)\n' +
            'UI card summary: 当前线程会话快捷控制（chief1）。\n' +
            'Interaction: Owner clicked "停止当前轮次"',
        }],
      },
    });
    assert.deepEqual(interrupted, ['chief1']);
    assert.match(stopClick.notifications[0].params.update.content.text, /已向 `chief1` 发送中断信号/);

    // Sanity check standalone parser
    assert.deepEqual(
      parseThreadMenuCardInteraction('UI card summary: 当前线程会话快捷控制\nInteraction: clicked "拉取最新完整回复"'),
      { action: 'last' }
    );
  } finally {
    harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('!handover bare command emits adaptive card (input for 1 route, select for 2+) and submission archives old thread', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-ho-card-'));
  const cfgPath = join(dir, 'routes.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      hcBin: 'mock-hc',
      defaultMode: 'reply',
      allowedUserIds: ['user_owner'],
      projects: [{ roomId: 'room_project', roomName: 'project-coding', repoPath: '/tmp/demo-repo' }],
      routes: [
        {
          id: 'r1',
          match: { roomId: 'room_project', roomName: 'project-coding', threadRootId: 'thr_c1' },
          target: 'chief1',
          title: 'chief1 — Demo',
        },
        {
          id: 'r2',
          match: { roomId: 'room_project', roomName: 'project-coding', threadRootId: 'thr_c2' },
          target: 'chief2',
          title: 'chief2 — Demo',
        },
      ],
    }),
    'utf8'
  );

  // Single-route adaptive fallback uses `input` (never a 1-option `select`)
  const singleSpec = buildHandoverCardSpec({
    activeRoutes: [{ target: 'chief1', title: 'chief1 — Demo' }],
    liveTerminals: [{ name: 'chief4', agent: 'claude-code', status: 'idle' }],
    roomName: 'project-coding',
  });
  assert.equal(singleSpec.blocks[1].fields[0].type, 'input');
  assert.equal(singleSpec.blocks[1].fields[0].defaultValue, 'chief1');
  assert.equal(singleSpec.blocks[1].fields[1].type, 'input');

  const liveMap = {
    chief1: { name: 'chief1', state: 'live', cwd: '/tmp/demo-repo', agent: 'antigravity', status: 'idle' },
    chief2: { name: 'chief2', state: 'live', cwd: '/tmp/demo-repo', agent: 'claude-code', status: 'idle' },
    chief4: { name: 'chief4', state: 'live', cwd: '/tmp/demo-repo', agent: 'codex', status: 'idle' },
  };
  const mockHc = {
    async list() {
      return Object.values(liveMap);
    },
    async get(target) {
      if (!liveMap[target]) throw new Error('not found');
      return { ...liveMap[target], status: { state: 'idle', app: liveMap[target].agent } };
    },
    async setLabels() {},
  };

  const threadNotes = [];
  const mockThreads = {
    async createSessionThread(opts) {
      return { threadRootId: `thr_${opts.target}`, title: opts.title };
    },
    async postThreadNote(opts) {
      threadNotes.push(opts);
    },
  };

  const publishedUi = [];
  const harness = createJsonRpcHarness({
    configPath: cfgPath,
    hcClientFactory: () => mockHc,
    threadsClientFactory: () => mockThreads,
    richUiPublisher: async (payload) => {
      publishedUi.push(payload);
      return { htmlPublished: 0, cardsPublished: payload.cardSpecs.length, warnings: [] };
    },
  });

  try {
    await harness.sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    const sess = await harness.sendReq({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });
    const sid = sess.resp.result.sessionId;

    // 1. Bare `!handover` emits select-based handover card
    const hoCardRes = await harness.sendReq({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_ho_card_1\n[User Request]\nAuthor: Owner (human, `user_owner`)\n!handover',
        }],
      },
    });
    assert.match(hoCardRes.notifications[0].params.update.content.text, /请在下方卡片选择/);
    assert.equal(publishedUi.length, 1);
    const compiledHo = compileKylonCard(publishedUi[0].cardSpecs[0]);
    assert.equal(compiledHo.blocks[1].fields[0].type, 'select');
    assert.equal(compiledHo.blocks[1].fields[1].type, 'select');

    // 2. Submitting handover card archives chief1 and opens chief4 thread
    const hoSubmit = await harness.sendReq({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text:
            '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_ho_card_2\n[User Request]\nAuthor: Owner (human, `user_owner`)\n' +
            'UI card summary: 将 project-coding 的旧会话交接给新会话。点「确认交接并归档旧线程」，点「暂不交接」保持现状。\n' +
            'Interaction: Owner clicked "确认交接并归档旧线程"; handover_from="chief1", handover_to="chief4", handover_title="chief4 — 接棒冲刺"',
        }],
      },
    });
    assert.match(hoSubmit.notifications[0].params.update.content.text, /已完成交接：`chief1` → /);
    assert.match(hoSubmit.notifications[0].params.update.content.text, /threads\/thr_chief4/);
    assert.equal(threadNotes.length, 1);
    assert.equal(threadNotes[0].threadRootId, 'thr_c1');

    const cfgAfter = await loadConfig(cfgPath);
    assert.equal(resolveRoute(cfgAfter, { roomId: 'room_project', threadRootId: 'thr_c1' }).handedOverTo.target, 'chief4');
    assert.equal(resolveRoute(cfgAfter, { roomId: 'room_project', threadRootId: 'thr_chief4' }).target, 'chief4');

    // Cancel handover
    assert.deepEqual(
      parseHandoverCardInteraction(
        'UI card summary: 将旧会话交接。点「确认交接并归档旧线程」，点「暂不交接」。\nInteraction: Owner clicked "暂不交接"'
      ),
      { action: 'cancel' }
    );
  } finally {
    harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('herdr-watchd splits long async replies (>3400 chars) cleanly at paragraph boundaries without truncation', async () => {
  const sections = [];
  for (let i = 1; i <= 6; i++) {
    sections.push(`❓ **Q${i}** - 问题标题 ${i}\n${'详细说明内容测试段落。'.repeat(110)}`);
  }
  const longReply = sections.join('\n\n');
  assert.ok(longReply.length > 6000);

  const chunks = splitNotifyChunks(longReply, 3400);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 3400));
  assert.equal(chunks.join('\n\n'), longReply);

  const dir = await mkdtemp(join(tmpdir(), 'herdr-watch-chunk-'));
  const watchStore = createWatchStore(join(dir, 'watches'));
  try {
    const ticket = await watchStore.write('chief-long', {
      target: 'chief-long',
      roomId: 'room_project',
      threadRootId: 'thr_long',
      beforeText: '',
      sentText: '请出 Q1-Q6',
      beforeStatusMsg: '',
      lastDeliveredText: '',
      createdAt: new Date().toISOString(),
    });
    const sent = [];
    const res = await processWatchTicket(ticket, {
      watchStore,
      stabilityMap: new Map(),
      hcClientFactory: () => ({
        async get() {
          return { state: 'live', turn: 1, status: { state: 'done', msg: '' } };
        },
        async read() {
          return { text: `> 请出 Q1-Q6\n${longReply}` };
        },
      }),
      notifyRunner: async (args) => {
        sent.push(args);
      },
      logger: () => {},
    });
    assert.equal(res.action, 'final_delivered');
    assert.equal(sent.length, chunks.length);
    assert.ok(sent[0].includes('--urgent'));
    assert.ok(!sent[1].includes('--urgent'));
    assert.match(sent[0][3], /（1\/\d+）/);
    assert.match(sent[sent.length - 1][3], /（\d+\/\d+）/);
    assert.equal(sent.map((a) => a[1]).join('\n\n'), longReply);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('herdr-watchd routes long replies via single-POST richDeliverer first and checkpoints plain-webhook chunks without duplicating on 429', async () => {
  const sections = [];
  for (let i = 1; i <= 6; i++) {
    sections.push(`段落 ${i}\n${'这是一段很长的背景调研和用例对比分析正文。'.repeat(160)}`);
  }
  const hugeReply = sections.join('\n\n');
  const expectedChunks = splitNotifyChunks(hugeReply, 3400);
  assert.ok(expectedChunks.length >= 5);

  const dir = await mkdtemp(join(tmpdir(), 'herdr-watch-429-'));
  const watchStore = createWatchStore(join(dir, 'watches'));
  try {
    // 1. With richDeliverer available, huge plain-text reply uses ONE single richDeliverer call (no webhook burst!)
    const richCalls = [];
    const ticketRich = await watchStore.write('chief-rich-long', {
      target: 'chief-rich-long',
      roomId: 'room_project',
      threadRootId: 'thr_rich',
      beforeText: '',
      sentText: '出方案',
      beforeStatusMsg: '',
      lastDeliveredText: '',
      createdAt: new Date().toISOString(),
    });
    const resRich = await processWatchTicket(ticketRich, {
      watchStore,
      stabilityMap: new Map(),
      hcClientFactory: () => ({
        async get() { return { state: 'live', turn: 1, status: { state: 'done', msg: '' } }; },
        async read() { return { text: `> 出方案\n${hugeReply}` }; },
      }),
      notifyRunner: async () => { throw new Error('should not hit plain webhook when richDeliverer succeeds'); },
      richDeliverer: async (payload) => {
        richCalls.push(payload);
        return { delivered: true, eventId: 'evt_rich_long_1' };
      },
      logger: () => {},
    });
    assert.equal(resRich.action, 'final_delivered');
    assert.equal(richCalls.length, 1);
    assert.equal(richCalls[0].text, hugeReply);

    // 2. Plain fallback (no richDeliverer): sends batch of 3 chunks, hits backoff, resumes at chunk 4,
    //    and on HTTP 429 on chunk 5 checkpoints chunk 4 so chunks 1..4 are NEVER re-sent!
    const ticketPlain = await watchStore.write('chief-plain-long', {
      target: 'chief-plain-long',
      roomId: 'room_project',
      threadRootId: 'thr_plain',
      beforeText: '',
      sentText: '出方案',
      beforeStatusMsg: '',
      lastDeliveredText: '',
      createdAt: new Date().toISOString(),
    });
    const plainSent = [];
    let failOnceAtIdx = 4; // 5th chunk (0-based 4) throws 429 once
    const fakeHc = () => ({
      async get() { return { state: 'live', turn: 1, status: { state: 'done', msg: '' } }; },
      async read() { return { text: `> 出方案\n${hugeReply}` }; },
    });
    const fakeNotify = async (args) => {
      const idx = plainSent.length;
      if (idx === failOnceAtIdx) {
        failOnceAtIdx = -1;
        throw new Error('Webhook POST failed (429): {"error":"Webhook endpoint rate limit exceeded","retryAfterMs":30000}');
      }
      plainSent.push(args);
    };

    const t0 = 1_700_000_000_000;
    const r1 = await processWatchTicket(ticketPlain, {
      watchStore,
      stabilityMap: new Map(),
      hcClientFactory: fakeHc,
      notifyRunner: fakeNotify,
      richDeliverer: null,
      logger: () => {},
      nowMs: t0,
    });
    assert.equal(r1.action, 'partial_delivered');
    assert.equal(r1.sentCount, 3);
    assert.equal(plainSent.length, 3);

    // During backoff window, ticket sleeps and sends nothing
    const saved1 = await watchStore.read('chief-plain-long');
    const rBackoff = await processWatchTicket(saved1, {
      watchStore,
      stabilityMap: new Map(),
      hcClientFactory: fakeHc,
      notifyRunner: fakeNotify,
      richDeliverer: null,
      logger: () => {},
      nowMs: t0 + 10000,
    });
    assert.equal(rBackoff.action, 'backoff');
    assert.equal(plainSent.length, 3);

    // After backoff: sends chunk 4, hits 429 on chunk 5 -> checkpoints sentCount=4 (never re-sends 1..4!)
    const r2 = await processWatchTicket(saved1, {
      watchStore,
      stabilityMap: new Map(),
      hcClientFactory: fakeHc,
      notifyRunner: fakeNotify,
      richDeliverer: null,
      logger: () => {},
      nowMs: saved1.nextAttemptAfterMs + 100,
    });
    assert.equal(r2.action, 'partial_delivered');
    assert.equal(r2.sentCount, 4);
    assert.equal(plainSent.length, 4);

    // After 429 retryAfterMs cooldown: finishes remaining chunks cleanly and clears ticket!
    const saved2 = await watchStore.read('chief-plain-long');
    const r3 = await processWatchTicket(saved2, {
      watchStore,
      stabilityMap: new Map(),
      hcClientFactory: fakeHc,
      notifyRunner: fakeNotify,
      richDeliverer: null,
      logger: () => {},
      nowMs: saved2.nextAttemptAfterMs + 100,
    });
    assert.equal(r3.action, 'final_delivered');
    assert.equal(plainSent.length, expectedChunks.length);
    assert.equal(plainSent.map((a) => a[1]).join('\n\n'), hugeReply);
    assert.equal(await watchStore.read('chief-plain-long'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stripTrailingChrome removes queued incoming <hc> messages bar, wrapped task footer, and live subagent bar without touching real prose', () => {
  const screen = [
    '> 汇总当前进展',
    '  当前主线进度正常，所有检查已通过。',
    '  ▸ 这一行是正文里的正常箭头列表，必须保留。',
    '────────────────────────────────────────────────────',
    '  ▸ <hc from="t9q chief2">【chief2 回 t100】收到，你好。这边正在跑一条测试线...',
    '    第二行折行内容...',
    '  ▸ <hc from="t9q chief2">【chief2】现在开始落车，约 1 小时内门被我占着。 </hc>',
    '  ▸ <hc from="t9q chief2">【chief2】给你一个工具层修正... (alt+m to send immediately)',
    '  Press up to edit queued messages',
    '  ● Agent(research: Docs Auditor) · Gemini 4 Neon  Reading file · 3m17s',
    '────────────────────────────────────────────────────',
    '  auto · Gemini 4 Neon · xhigh · 3 task(s) · /',
    '  tasks',
  ].join('\n');

  const stripped = stripTrailingChrome(screen).join('\n');
  assert.doesNotMatch(stripped, /<hc from=/);
  assert.doesNotMatch(stripped, /Press up to edit queued messages/);
  assert.doesNotMatch(stripped, /alt\+m to send immediately/);
  assert.doesNotMatch(stripped, /3 task\(s\)/);
  assert.doesNotMatch(stripped, /Agent\(research:/);
  assert.match(stripped, /当前主线进度正常，所有检查已通过。/);
  assert.match(stripped, /这一行是正文里的正常箭头列表，必须保留。/);

  const extracted = extractNewReply({ beforeText: '', afterText: screen, sentText: '汇总当前进展' });
  assert.equal(
    extracted,
    '当前主线进度正常，所有检查已通过。\n▸ 这一行是正文里的正常箭头列表，必须保留。'
  );
});

test('zero-skill quick-mount card: detects newly spawned top-level sessions on live & async turns, mounts from inside thread with Herdr space placement, and ignores child sessions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-quick-mount-'));
  try {
    const configPath = join(dir, 'routes.json');
    const config = {
      configPath,
      hcBin: 'hc',
      herdrAppBin: false,
      readHistoryLines: 100,
      waitChunkSeconds: 5,
      maxWaitRounds: 1,
      earlyReplyCheckSeconds: 0,
      projects: [
        {
          roomId: 'room_proj',
          roomName: 'demo-coding',
          repoPath: '/tmp/demo-repo',
          herdrSpaceId: 'space_demo_1',
          autoAttachNamedSessions: false,
          promptAttachNewSessions: true,
        },
      ],
      routes: [
        {
          id: 'demo-chief-main',
          match: { roomId: 'room_proj', roomName: 'demo-coding', threadRootId: 'thr_main' },
          target: 'chief-main',
          title: 'chief-main — demo-coding',
          mode: 'reply',
        },
      ],
    };
    await writeFile(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');

    const labelsByTarget = new Map();
    let spawnedNewSession = false;
    const makeFakeHc = () => ({
      async list() {
        const base = [
          { address: 't1', name: 'chief-main', agent: 'antigravity', cwd: '/tmp/demo-repo', state: 'live', status: 'done' },
          { address: 't2', name: 'child-worker', agent: 'claude-code', cwd: '/tmp/demo-repo', state: 'live', status: 'working', parent: 't1' },
        ];
        if (spawnedNewSession) {
          base.push({ address: 't3', name: 'perf-chief', agent: 'antigravity', cwd: '/tmp/demo-repo', state: 'live', status: 'working' });
        }
        return base;
      },
      async get(target) {
        if (target === 'chief-main' || target === 't1') {
          return { address: 't1', name: 'chief-main', cwd: '/tmp/demo-repo', state: 'live', parent: null, turn: 2, status: { app: 'antigravity', state: 'done', msg: '' }, labels: {} };
        }
        if (target === 'child-worker' || target === 't2') {
          return { address: 't2', name: 'child-worker', cwd: '/tmp/demo-repo', state: 'live', parent: 't1', turn: 0, status: { app: 'claude-code', state: 'working' }, labels: {} };
        }
        if (target === 'perf-chief' || target === 't3') {
          return {
            address: 't3',
            name: 'perf-chief',
            cwd: '/tmp/demo-repo',
            state: 'live',
            parent: null,
            turn: 0,
            status: { app: 'antigravity', state: 'working' },
            labels: labelsByTarget.get('perf-chief') || {},
          };
        }
        throw new Error(`not found: ${target}`);
      },
      async read() {
        return { text: spawnedNewSession ? '> 起一个性能 Chief\n已拉起 perf-chief 负责性能架构。' : '' };
      },
      async send() {
        spawnedNewSession = true;
        return { wait: { ended: true, reason: 'done' } };
      },
      async setLabels(target, labels) {
        labelsByTarget.set(target, { ...(labelsByTarget.get(target) || {}), ...labels });
      },
    });

    const hc = makeFakeHc();
    const watchStore = createWatchStore(join(dir, 'watches'));
    const watermarkStore = createWatermarkStore(join(dir, 'watermarks'));
    const liveRes = await forwardToChief({
      userText: '起一个性能 Chief',
      parsed: { workspaceId: 'ws_demo', roomId: 'room_proj', roomName: 'demo-coding', threadRootId: 'thr_main', authorId: 'user_owner' },
      route: config.routes[0],
      config,
      hc,
      feedback: null,
      watchStore,
      watermarkStore,
    });

    assert.match(liveRes.text, /已拉起 perf-chief/);
    assert.equal(liveRes.extraCards?.length, 1);
    const compiled = compileKylonCard(liveRes.extraCards[0]);
    assert.equal(compiled.actions.length, 2);
    assert.equal(compiled.actions[0].actionId, 'open_session_direct:perf-chief');
    assert.equal(compiled.actions[1].actionId, 'open_session_cancel');
    assert.equal(compiled.actions[1].description, undefined);
    assert.equal(labelsByTarget.get('perf-chief')?.kylon_mount_prompted, '1');

    // Clicking "忽略（临时帮手）" inside the thread keeps the room clean
    const cancelMsg = await handleLobbyCardInteraction(
      'Interaction: User clicked "忽略（临时帮手）"',
      { config, project: config.projects[0], hc, parsed: { workspaceId: 'ws_demo', roomId: 'room_proj', threadRootId: 'thr_main' }, threadsClient: null }
    );
    assert.match(cancelMsg, /已忽略/);

    // Clicking "挂载 perf-chief 为独立线程" INSIDE the Chief's thread creates the new thread AND places it into Herdr Space!
    const createdThreads = [];
    const mountMsg = await handleLobbyCardInteraction(
      'Interaction: User clicked "挂载 perf-chief 为独立线程"',
      {
        config,
        project: config.projects[0],
        hc,
        parsed: { workspaceId: 'ws_demo', roomId: 'room_proj', roomName: 'demo-coding', threadRootId: 'thr_main', authorId: 'user_owner' },
        threadsClient: {
          async createSessionThread(opts) {
            createdThreads.push(opts);
            return { threadRootId: 'thr_perf_new', title: opts.title };
          },
        },
      }
    );
    assert.match(mountMsg, /已为会话 `perf-chief` 创建专属线程/);
    assert.equal(createdThreads.length, 1);
    assert.equal(labelsByTarget.get('perf-chief')?.kylon_thread, 'thr_perf_new');
    assert.equal(labelsByTarget.get('perf-chief')?.['herdr.space'], 'space_demo_1');
    assert.ok(labelsByTarget.get('perf-chief')?.['herdr.tab']);

    // Async path (`herdr-watchd`): attaches 1-tap mount card via richDeliverer ONCE for a new unbound top-level session
    const asyncRich = [];
    const seen = new Set(['t1', 't2', 't3']);
    const wmStore2 = createWatermarkStore(join(dir, 'watermarks2'));
    await wmStore2.markDelivered('chief-main', { turn: 2, statusMs: 1000, deliveredReply: 'old reply' });
    let asyncNewLive = true;
    const asyncLabels = new Map();
    const asyncHcFactory = () => ({
      async list() {
        return [
          { address: 't1', name: 'chief-main', agent: 'antigravity', cwd: '/tmp/demo-repo', state: 'live', status: 'done' },
          ...(asyncNewLive
            ? [{ address: 't4', name: 'ux-chief', agent: 'claude-code', cwd: '/tmp/demo-repo', state: 'live', status: 'working' }]
            : []),
        ];
      },
      async get(target) {
        if (target === 'chief-main') {
          return { address: 't1', name: 'chief-main', cwd: '/tmp/demo-repo', state: 'live', parent: null, turn: 3, status_ms: 2000, status: { app: 'antigravity', state: 'done' } };
        }
        if (target === 'ux-chief') {
          return { address: 't4', name: 'ux-chief', cwd: '/tmp/demo-repo', state: 'live', parent: null, turn: 0, status: { app: 'claude-code', state: 'working' }, labels: asyncLabels.get('ux-chief') || {} };
        }
        throw new Error('missing');
      },
      async read() {
        return { text: '> 异步安排\n已顺手拉起 ux-chief 调研交互方案。' };
      },
      async setLabels(target, labels) {
        asyncLabels.set(target, { ...(asyncLabels.get(target) || {}), ...labels });
      },
    });

    const asyncResults = await scanBoundSessionsForAsyncWakeups({
      config,
      watermarkStore: wmStore2,
      asyncStabilityMap: new Map(),
      seenTerminalAddresses: seen,
      hcClientFactory: asyncHcFactory,
      notifyRunner: async () => { throw new Error('expected richDeliverer for mount card'); },
      richDeliverer: async (payload) => {
        asyncRich.push(payload);
        return { delivered: true, eventId: 'evt_mount_1' };
      },
      logger: () => {},
    });
    assert.equal(asyncResults.length, 1);
    assert.equal(asyncResults[0].hasCard, true);
    assert.equal(asyncRich.length, 1);
    assert.equal(asyncRich[0].cardSpecs.length, 1);
    assert.equal(asyncRich[0].cardSpecs[0].actions[0].actionId, 'open_session_direct:ux-chief');
    assert.equal(seen.has('t4'), true);

    // Multi-session card compiles with unique fieldId
    const multiSpec = buildQuickMountCardSpec(
      [
        { name: 'alpha-chief', agent: 'agy', status: 'working' },
        { name: 'beta-chief', agent: 'claude-code', status: 'done' },
      ],
      { roomName: 'demo-coding' }
    );
    const multiCompiled = compileKylonCard(multiSpec);
    assert.deepEqual(collectAllFieldIds(multiCompiled), ['open_session_target']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
