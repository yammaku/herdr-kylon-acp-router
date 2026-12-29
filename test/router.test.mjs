import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseIncomingPrompt, stripLeadingMentions } from '../src/prompt-parser.mjs';
import { resolveRoute } from '../src/config.mjs';
import { extractNewReply, extractLatestTurnReply, stripTrailingChrome, hasActiveForegroundSpinner, isForegroundPromptIdle, extractDeltaAfterDelivered } from '../src/reply-extractor.mjs';
import { readClaudeTurnReply, parseClaudeTranscriptTail, encodeClaudeProjectDir } from '../src/claude-transcript.mjs';
import { buildBlockedDialogPayload, handleBlockedCardInteraction, isPassiveBlockedStatus } from '../src/blocked-dialog.mjs';
import { createWatchStore } from '../src/watch-store.mjs';
import { createWatermarkStore } from '../src/watermark-store.mjs';
import { processWatchTicket, scanForNewAutoAttachSessions, scanBoundSessionsForAsyncWakeups, scanChildBlockedDialogs, triggerRichAsyncDelivery } from '../bin/herdr-watchd.mjs';
import { createAsyncDeliveryStore, extractAsyncDeliveryTrigger, tryHandleVerifiedAsyncDelivery } from '../src/async-delivery.mjs';
import { createAcpServer } from '../src/acp-server.mjs';
import { findNewerHumanMessages, createKylonFeedback } from '../src/kylon-feedback.mjs';
import { forwardToChief, handleShortcut, formatTaggedReply, hasTransientCliSurvey } from '../src/router.mjs';
import { createTurnStateStore } from '../src/turn-state.mjs';
import {
  extractAttachmentDirectives,
  isSensitiveFilePath,
  uploadAndAttachFiles,
  downloadAndStageInboundAttachments,
  appendInboundAttachmentsNote,
} from '../src/attachments.mjs';
import { extractRichUiDirectives, compileKylonCard, publishRichUi, repairTuiWrappedJson } from '../src/ui-cards.mjs';
import { loadConfig, resolveProject } from '../src/config.mjs';
import { runChiefNotify } from '../bin/chief-notify.mjs';
import { runChiefThread } from '../bin/chief-thread.mjs';
import { parseSessionBindDirective } from '../src/session-bind.mjs';
import { extractThreadRootIdFromOutput } from '../src/kylon-threads.mjs';

test('parseIncomingPrompt extracts Kylon room, thread, trigger, author, and clean user text', () => {
  const sample = [
    '[Current Assignment Context]',
    '- Workspace: ws_demo',
    '- Room: room_dev',
    '- Thread root: thr_sandbox',
    '- Trigger message: abc12345',
    '',
    '[User Request]',
    'Author: Owner (human, `user_123`)',
    '帮我跑一下测试并总结 diff',
  ].join('\n');

  const parsed = parseIncomingPrompt(sample);
  assert.equal(parsed.isKylonEnvelope, true);
  assert.equal(parsed.workspaceId, 'ws_demo');
  assert.equal(parsed.roomId, 'room_dev');
  assert.equal(parsed.threadRootId, 'thr_sandbox');
  assert.equal(parsed.triggerMessageId, 'abc12345');
  assert.equal(parsed.authorName, 'Owner');
  assert.equal(parsed.authorType, 'human');
  assert.equal(parsed.userText, '帮我跑一下测试并总结 diff');
});

test('parseIncomingPrompt ignores Room Snapshot room name and extracts real roomId from Assignment Context', () => {
  const firstTurn = [
    '## Room Snapshot',
    '- Room: coding-room',
    '- Kind: topic room.',
    '',
    '[Current Assignment Context]',
    '- Workspace: ws_demo',
    '- Room: room_dev',
    '- Trigger message: msg_first_1',
    '',
    '[User Request]',
    'Author: Owner (human, `user_123`)',
    '@Coding Chief !status',
  ].join('\n');

  const parsed = parseIncomingPrompt(firstTurn);
  assert.equal(parsed.roomName, 'coding-room');
  assert.equal(parsed.roomId, 'room_dev');
  assert.equal(parsed.workspaceId, 'ws_demo');
  assert.equal(parsed.triggerMessageId, 'msg_first_1');
});

test('parseIncomingPrompt detects agent and system authors for anti-loop guard', () => {
  const agentMsg = `[Current Assignment Context]\n- Room: r1\n[User Request]\nAuthor: ChiefBot (agent, \`ag_1\`)\nDone.`;
  const sysMsg = `[Current Assignment Context]\n- Room: r1\n[User Request]\nAuthor: Kylon, not a person (nobody sent this)\n[Agent Trigger] intro`;

  assert.equal(parseIncomingPrompt(agentMsg).authorType, 'agent');
  assert.equal(parseIncomingPrompt(sysMsg).authorType, 'system');
});

test('stripLeadingMentions strips multi-word agent mentions before shortcuts and prompts', () => {
  const configured = ['@Coding Chief', '@agent_chief'];
  assert.equal(stripLeadingMentions('@Coding Chief !status', configured), '!status');
  assert.equal(stripLeadingMentions('@Coding Chief, !now 先修 bug', configured), '!now 先修 bug');
  assert.equal(stripLeadingMentions('@agent_chief 检查测试', configured), '检查测试');
  assert.equal(stripLeadingMentions('直接提问', configured), '直接提问');
});

test('resolveRoute prioritizes exact room+thread over room-only over fallback', () => {
  const config = {
    defaultMode: 'reply',
    fallbackTarget: 'chief-default',
    routes: [
      { id: 'room-route', match: { roomId: 'r1' }, target: 'chief-room' },
      { id: 'thread-route', match: { roomId: 'r1', threadRootId: 't1' }, target: 'chief-thread' },
    ],
  };

  assert.equal(resolveRoute(config, { roomId: 'r1', threadRootId: 't1' }).target, 'chief-thread');
  assert.equal(resolveRoute(config, { roomId: 'r1', threadRootId: 't2' }).target, 'chief-room');
  assert.equal(resolveRoute(config, { roomId: 'r9' }).target, 'chief-default');
});

test('extractNewReply strips TUI borders, prompt echo, thought lines, and footers', () => {
  const before = [
    'Old line 1',
    'Old line 2',
    '────────────────────────────────────────',
    '>',
    '────────────────────────────────────────',
    '? for shortcuts   auto · Gemini 4 Neon · xhigh',
  ].join('\n');

  const after = [
    'Old line 1',
    'Old line 2',
    '────────────────────────────────────────',
    '> Run tests and report count',
    '○ Thought for 4s (checking test output...)',
    '● Ran (node --test)',
    '',
    '  All 12 tests passed with 0 failures.',
    '',
    '────────────────────────────────────────',
    '>',
    '────────────────────────────────────────',
    '? for shortcuts   auto · Gemini 4 Neon · xhigh',
    '[hc] incomplete: older output may be missing',
  ].join('\n');

  const extracted = extractNewReply({
    beforeText: before,
    afterText: after,
    sentText: 'Run tests and report count',
  });

  assert.match(extracted, /All 12 tests passed with 0 failures\./);
  assert.doesNotMatch(extracted, /Old line 1/);
  assert.doesNotMatch(extracted, /Thought for 4s/);
  assert.doesNotMatch(extracted, /for shortcuts/);
  assert.doesNotMatch(extracted, /\[hc\] incomplete/);
});

test('extractNewReply handles two identical consecutive prompts and replies', () => {
  const turnBlock = [
    '────────────────────────────────────────',
    '> Report status',
    '',
    '  Test count: 12/12 passing.',
  ].join('\n');

  const extracted = extractNewReply({
    beforeText: `${turnBlock}\n────────────────────────────────────────\n>\n`,
    afterText: `${turnBlock}\n${turnBlock}\n────────────────────────────────────────\n>\n`,
    sentText: 'Report status',
  });

  assert.equal(extracted, '  Test count: 12/12 passing.'.trim());
});

test('ACP server full JSON-RPC handshake, routing, shortcut, anti-loop, and dedup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-acp-test-'));
  const cfgPath = join(dir, 'routes.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      hcBin: 'mock-hc',
      defaultMode: 'reply',
      routes: [{ id: 'r1', match: { roomId: 'room_project' }, target: 'chief3', mode: 'reply' }],
    }),
    'utf8'
  );

  const sentPrompts = [];
  let screenState = 'Previous turn output\n────────────────────────\n>\n';
  const mockHc = {
    async listTable() {
      return '● t52 chief3 antigravity Demo done';
    },
    async get(target) {
      assert.equal(target, 'chief3');
      return { state: 'live', turn: 2, status: { state: 'done', msg: 'Summary OK' } };
    },
    async read() {
      return { text: screenState };
    },
    async send(target, text, opts) {
      sentPrompts.push({ target, text, opts });
      screenState += `> ${text}\n\nChief reply: handled "${text}" cleanly.\n────────────────────────\n>\n`;
      return { reason: 'done' };
    },
    async wait() {
      return { reason: 'done' };
    },
    async interrupt() {
      return 'interrupted';
    },
    async keys() {
      return 'keys sent';
    },
  };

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
    configPath: cfgPath,
    hcClientFactory: () => mockHc,
    feedbackFactory: () => ({
      async markWorking() {},
      async markDone() {},
      startActiveQueueWatcher() { return { stop() {} }; },
    }),
  });
  const rl = server.start();

  const sendReq = async (obj) => {
    const startLen = received.length;
    input.write(JSON.stringify(obj) + '\n');
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 10));
      const resp = received.slice(startLen).find((m) => m.id === obj.id);
      if (resp) return { resp, notifications: received.slice(startLen).filter((m) => m.id === undefined) };
    }
    throw new Error(`Timed out waiting for response id=${obj.id}`);
  };

  try {
    // 1. Initialize
    const init = await sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    assert.equal(init.resp.result.protocolVersion, 1);
    assert.equal(init.resp.result.agentInfo.name, 'herdr-acp-router');

    // 2. session/new
    const sess = await sendReq({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });
    const sessionId = sess.resp.result.sessionId;
    assert.ok(sessionId.startsWith('sess_'));

    // 3. !status shortcut (must NOT invoke hc.send)
    const statusRes = await sendReq({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId,
        prompt: [
          {
            type: 'text',
            text: '[Current Assignment Context]\n- Room: room_project\n- Trigger message: m1\n[User Request]\nAuthor: Owner (human, `u1`)\n!status',
          },
        ],
      },
    });
    assert.equal(statusRes.resp.result.stopReason, 'end_turn');
    assert.equal(sentPrompts.length, 0);
    assert.match(statusRes.notifications[0].params.update.content.text, /chief3/);

    // 4. Normal human prompt -> forwards to hc.send(--wait) and returns extracted reply
    const promptRes = await sendReq({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: {
        sessionId,
        prompt: [
          {
            type: 'text',
            text: '[Current Assignment Context]\n- Room: room_project\n- Trigger message: m2\n[User Request]\nAuthor: Owner (human, `u1`)\n检查 iOS 构建状态',
          },
        ],
      },
    });
    assert.equal(promptRes.resp.result.stopReason, 'end_turn');
    assert.equal(sentPrompts.length, 1);
    assert.equal(sentPrompts[0].opts.wait, true);
    assert.match(promptRes.notifications[0].params.update.content.text, /Chief reply: handled "检查 iOS 构建状态" cleanly\./);

    // 5. Duplicate trigger ID is silently deduplicated
    const dupRes = await sendReq({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: {
        sessionId,
        prompt: [
          {
            type: 'text',
            text: '[Current Assignment Context]\n- Room: room_project\n- Trigger message: m2\n[User Request]\nAuthor: Owner (human, `u1`)\n检查 iOS 构建状态',
          },
        ],
      },
    });
    assert.equal(sentPrompts.length, 1);
    assert.equal(dupRes.notifications[0].params.update.content.text, 'NO_REPLY');

    // 6. Agent author is blocked by anti-loop guard
    const loopRes = await sendReq({
      jsonrpc: '2.0',
      id: 6,
      method: 'session/prompt',
      params: {
        sessionId,
        prompt: [
          {
            type: 'text',
            text: '[Current Assignment Context]\n- Room: room_project\n- Trigger message: m3\n[User Request]\nAuthor: OtherAgent (agent, `ag_9`)\nEcho message',
          },
        ],
      },
    });
    assert.equal(sentPrompts.length, 1);
    assert.equal(loopRes.notifications[0].params.update.content.text, 'NO_REPLY');
  } finally {
    rl.close();
    input.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('findNewerHumanMessages finds queued human messages in both thread and room order', () => {
  const threadReplies = [
    { id: 'm1', senderType: 'human', content: 'first' },
    { id: 'a1', senderType: 'agent', content: 'working' },
    { id: 'm2', senderType: 'human', content: 'second queued' },
    { id: 'm3', senderType: 'human', content: 'third queued' },
  ];
  const foundThread = findNewerHumanMessages({
    items: threadReplies,
    currentMessageId: 'm1',
    newestFirst: false,
  });
  assert.deepEqual(foundThread.map((m) => m.id), ['m2', 'm3']);

  const roomRecent = [
    { id: 'm3', senderType: 'human', content: 'third queued' },
    { id: 'm2', senderType: 'human', content: 'second queued' },
    { id: 'a1', senderType: 'agent', content: 'agent note' },
    { id: 'm1', senderType: 'human', content: 'first' },
    { id: 'm0', senderType: 'human', content: 'older' },
  ];
  const foundRoom = findNewerHumanMessages({
    items: roomRecent,
    currentMessageId: 'm1',
    newestFirst: true,
  });
  assert.deepEqual(foundRoom.map((m) => m.id), ['m2', 'm3']);
});

test('preempt-safe FIFO queue: Turn 1 cancel preserves Chief, Turn 2 tags ⏰, recovers Msg 1 (✅), then runs Msg 2 (👀->✅)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-state-queue-'));
  const stateStore = createTurnStateStore(dir);
  const events = [];

  const feedback = createKylonFeedback({
    kylonBin: 'mock-kylon',
    exec: async (_bin, args) => {
      if (args[1] === 'reaction') {
        const op = args[2];
        const msgId = args[args.indexOf('--message') + 1];
        const key = args[args.indexOf('--key') + 1];
        events.push(`${op}:${msgId}:${key}`);
      }
      return 'ok';
    },
  });

  let chiefState = 'idle';
  let interrupted = false;
  let screen = 'Prev\n──────────────\n>\n';
  let finishTask1;

  const mockHc = {
    async get() {
      return { state: 'live', turn: 1, status: { state: chiefState, msg: '' } };
    },
    async read() {
      return { text: screen };
    },
    async send(_target, text, { signal } = {}) {
      if (text === 'task 1') {
        chiefState = 'working';
        screen += `> ${text}\n`;
        return new Promise((res, rej) => {
          finishTask1 = () => {
            screen += '\nFinished task 1\n──────────────\n>\n';
            chiefState = 'done';
            res({ reason: 'done' });
          };
          signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
        });
      }
      chiefState = 'working';
      screen += `> ${text}\n\nFinished ${text}\n──────────────\n>\n`;
      chiefState = 'done';
      return { reason: 'done' };
    },
    async wait() {
      if (chiefState === 'working') {
        await new Promise((r) => setTimeout(r, 20));
        finishTask1();
      }
      return { reason: 'done' };
    },
    async interrupt() {
      interrupted = true;
      return 'interrupted';
    },
  };

  try {
    // Turn 1 starts task 1 -> Kylon preempts Turn 1 with session/cancel (signal abort)
    const ac1 = new AbortController();
    const turn1Promise = forwardToChief({
      userText: 'task 1',
      parsed: { workspaceId: 'ws1', roomId: 'r1', threadRootId: 't1', triggerMessageId: 'm1' },
      route: { target: 'chief3', mode: 'reply' },
      config: { readHistoryLines: 100, waitChunkSeconds: 30, maxWaitRounds: 2 },
      hc: mockHc,
      feedback,
      signal: ac1.signal,
      stateStore,
    });

    await new Promise((r) => setTimeout(r, 25));
    ac1.abort();
    const res1 = await turn1Promise;
    assert.equal(res1.stopReason, 'cancelled');
    assert.equal(interrupted, false); // MUST NOT kill task 1 in hc!
    assert.ok(events.includes('add:m1:eyes'));

    // Turn 2 arrives while task 1 is still working -> marks m2 ⏰, waits, recovers task 1 (✅), runs task 2 (👀->✅)
    const res2 = await forwardToChief({
      userText: 'task 2 queued',
      parsed: { workspaceId: 'ws1', roomId: 'r1', threadRootId: 't1', triggerMessageId: 'm2' },
      route: { target: 'chief3', mode: 'reply' },
      config: { readHistoryLines: 100, waitChunkSeconds: 30, maxWaitRounds: 2 },
      hc: mockHc,
      feedback,
      stateStore,
    });

    assert.equal(res2.stopReason, 'end_turn');
    assert.match(res2.text, /Finished task 1/);
    assert.match(res2.text, /Finished task 2 queued/);
    assert.ok(events.includes('add:m2:alarm'));
    assert.ok(events.includes('add:m1:white_check'));
    assert.ok(events.includes('remove:m2:alarm'));
    assert.ok(events.includes('add:m2:eyes'));
    assert.ok(events.includes('add:m2:white_check'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('!now and !stop interrupt working Chief with 🔥 reaction and strip !now prefix', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-state-now-'));
  const stateStore = createTurnStateStore(dir);
  const events = [];
  const sentTexts = [];
  let chiefState = 'working';
  let interruptCount = 0;

  const feedback = createKylonFeedback({
    kylonBin: 'mock-kylon',
    exec: async (_bin, args) => {
      if (args[1] === 'reaction') {
        events.push(`${args[2]}:${args[args.indexOf('--message') + 1]}:${args[args.indexOf('--key') + 1]}`);
      }
      return 'ok';
    },
  });

  await stateStore.write('chief3', {
    inFlight: { ctx: { workspaceId: 'ws1', roomId: 'r1', triggerMessageId: 'm1' }, sentText: '慢任务', beforeText: '' },
    queue: [],
  });

  let screen = 'Prev\n──────────────\n>\n';
  const mockHc = {
    async get() {
      return { state: 'live', turn: 2, status: { state: chiefState, msg: '' } };
    },
    async read() {
      return { text: screen };
    },
    async send(_target, text) {
      sentTexts.push(text);
      screen += `> ${text}\n\n已处理：${text}\n──────────────\n>\n`;
      chiefState = 'done';
      return { reason: 'done' };
    },
    async wait() {
      return { reason: 'done' };
    },
    async interrupt() {
      interruptCount++;
      chiefState = 'idle';
      return 'interrupted';
    },
  };

  try {
    const resNow = await forwardToChief({
      userText: '!now 先修登录崩溃',
      parsed: { workspaceId: 'ws1', roomId: 'r1', threadRootId: null, triggerMessageId: 'm2' },
      route: { target: 'chief3', mode: 'reply' },
      config: { readHistoryLines: 100, waitChunkSeconds: 30, maxWaitRounds: 2 },
      hc: mockHc,
      feedback,
      stateStore,
    });

    assert.equal(interruptCount, 1);
    assert.equal(sentTexts[0], '先修登录崩溃');
    assert.ok(events.includes('add:m2:fire'));
    assert.ok(events.includes('remove:m1:eyes'));
    assert.ok(events.includes('add:m2:eyes'));
    assert.ok(events.includes('add:m2:white_check'));
    assert.match(resNow.text, /已处理：先修登录崩溃/);

    // Also test !stop shortcut
    chiefState = 'working';
    const stopText = await handleShortcut('!stop', {
      config: { routes: [] },
      route: { target: 'chief3', mode: 'reply' },
      hc: mockHc,
      feedback,
      parsed: { workspaceId: 'ws1', roomId: 'r1', triggerMessageId: 'm3' },
      stateStore,
    });
    assert.equal(interruptCount, 2);
    assert.match(stopText, /已向 `chief3` 发送中断信号/);
    assert.ok(events.includes('add:m3:fire'));
    assert.ok(events.includes('add:m3:white_check'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('allowedUserIds mechanically blocks unauthorized human callers before hc', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-acp-auth-'));
  const cfgPath = join(dir, 'routes.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      hcBin: 'mock-hc',
      allowedUserIds: ['user_owner'],
      routes: [{ id: 'r1', match: { roomId: 'room_project' }, target: 'chief3', mode: 'reply' }],
    }),
    'utf8'
  );

  let hcTouched = false;
  const mockHc = {
    async listTable() { hcTouched = true; return ''; },
    async get() { hcTouched = true; return { state: 'live', status: { state: 'idle' } }; },
    async read() { hcTouched = true; return { text: '' }; },
    async send() { hcTouched = true; return { reason: 'done' }; },
  };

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
    configPath: cfgPath,
    hcClientFactory: () => mockHc,
    feedbackFactory: () => ({
      async markWorking(c) { return c; },
      async markDone() {},
      startActiveQueueWatcher() { return { stop() {} }; },
    }),
  });
  const rl = server.start();

  const sendReq = async (obj) => {
    const startLen = received.length;
    input.write(JSON.stringify(obj) + '\n');
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 10));
      const resp = received.slice(startLen).find((m) => m.id === obj.id);
      if (resp) return { resp, notifications: received.slice(startLen).filter((m) => m.id === undefined) };
    }
    throw new Error(`Timeout id=${obj.id}`);
  };

  try {
    await sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    const sess = await sendReq({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });

    const denied = await sendReq({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: sess.resp.result.sessionId,
        prompt: [
          {
            type: 'text',
            text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: u_deny_1\n[User Request]\nAuthor: Teammate (human, `user_other`)\n!status',
          },
        ],
      },
    });

    assert.equal(hcTouched, false);
    assert.match(denied.notifications[0].params.update.content.text, /拦截未授权请求/);
  } finally {
    rl.close();
    input.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('KYLON_ATTACH directive extraction, sensitive file blocking, and upload+attach execution', async () => {
  const sample = [
    '模拟器录屏已完成，见附件。',
    'KYLON_ATTACH: `/tmp/demo.mp4`',
    '- KYLON_ATTACH: "/tmp/shot.png"',
    'KYLON_ATTACH: /tmp/demo.mp4',
  ].join('\n');

  const { cleanedText, paths } = extractAttachmentDirectives(sample);
  assert.equal(cleanedText, '模拟器录屏已完成，见附件。');
  assert.deepEqual(paths, ['/tmp/demo.mp4', '/tmp/shot.png']);

  assert.equal(isSensitiveFilePath('/app/.env'), true);
  assert.equal(isSensitiveFilePath('/app/.env.production'), true);
  assert.equal(isSensitiveFilePath('/Users/x/.ssh/id_rsa'), true);
  assert.equal(isSensitiveFilePath('/app/tls.key'), true);
  assert.equal(isSensitiveFilePath('/tmp/keyframe-shot.png'), false);
  assert.equal(isSensitiveFilePath('/tmp/simulator.mp4'), false);

  const calls = [];
  const res = await uploadAndAttachFiles({
    paths: ['/tmp/shot.png', '/app/.env', '/tmp/missing.png'],
    ctx: { workspaceId: 'ws1', roomId: 'r1' },
    kylonBin: 'mock-kylon',
    statFn: async (p) => {
      if (p.endsWith('missing.png')) throw new Error('ENOENT');
      return { isFile: () => true };
    },
    exec: async (_bin, args) => {
      calls.push(args);
      if (args[1] === 'file' && args[2] === 'upload') {
        return JSON.stringify({ ok: true, details: { fileId: 'file_abc123' } });
      }
      return 'attached';
    },
  });

  assert.deepEqual(res.attachedIds, ['file_abc123']);
  assert.equal(res.warnings.length, 2);
  assert.match(res.warnings[0], /敏感文件/);
  assert.match(res.warnings[1], /未找到本地附件/);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ['gateway', 'attach', '--file', 'file_abc123']);
});

test('!bind and !unbind dynamically manage Thread and Room routes in routes.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-bind-'));
  const cfgPath = join(dir, 'routes.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      hcBin: 'mock-hc',
      defaultMode: 'reply',
      routes: [{ id: 'project-default', match: { roomId: 'room_project', roomName: 'project-coding' }, target: 'chief3', mode: 'reply' }],
    }),
    'utf8'
  );

  const mockHc = {
    async get(target) {
      if (target === 'chief4') return { state: 'live', status: { state: 'idle' } };
      throw new Error('not found');
    },
  };

  try {
    const cfg1 = await loadConfig(cfgPath);
    // Reject unknown Chief
    const errMsg = await handleShortcut('!bind ghost', {
      config: cfg1,
      route: null,
      hc: mockHc,
      parsed: { roomId: 'room_project', roomName: 'project-coding', threadRootId: 'thr_1' },
    });
    assert.match(errMsg, /未找到/);

    // Bind specific Thread to chief4 without changing Room default
    const okThread = await handleShortcut('!bind chief4', {
      config: cfg1,
      route: null,
      hc: mockHc,
      parsed: { roomId: 'room_project', roomName: 'project-coding', threadRootId: 'thr_1' },
    });
    assert.match(okThread, /绑定到本机 `chief4`/);

    const cfg2 = await loadConfig(cfgPath);
    assert.equal(resolveRoute(cfg2, { roomId: 'room_project', threadRootId: 'thr_1' }).target, 'chief4');
    assert.equal(resolveRoute(cfg2, { roomId: 'room_project' }).target, 'chief3');

    // Unbind Thread -> falls back to room default chief3
    const unbindMsg = await handleShortcut('!unbind', {
      config: cfg2,
      route: null,
      hc: mockHc,
      parsed: { roomId: 'room_project', threadRootId: 'thr_1' },
    });
    assert.match(unbindMsg, /恢复跟随房间默认 Chief/);
    const cfg3 = await loadConfig(cfgPath);
    assert.equal(resolveRoute(cfg3, { roomId: 'room_project', threadRootId: 'thr_1' }).target, 'chief3');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('KYLON_HTML and KYLON_CARD extraction, compilation, and publishRichUi execution', async () => {
  const reply = [
    '架构评审页已经生成，顺便确认一下下一步。',
    'KYLON_HTML: /tmp/arch-review.html | 项目架构评审',
    '```kylon-card',
    JSON.stringify({
      question: '确认这一轮先修哪个模块？未选择前我保持现状。',
      options: [
        { label: '先修同步引擎', description: '优先解决离线冲突' },
        { label: '先修 iPhone 弹窗', description: '提升移动端流畅度' },
      ],
      submitLabel: '按所选模块开工',
    }),
    '```',
  ].join('\n');

  const extracted = extractRichUiDirectives(reply);
  assert.equal(extracted.cleanedText, '架构评审页已经生成，顺便确认一下下一步。');
  assert.deepEqual(extracted.htmlItems, [{ path: '/tmp/arch-review.html', title: '项目架构评审' }]);
  assert.equal(extracted.cardSpecs.length, 1);
  assert.equal(extracted.parseWarnings.length, 0);

  const compiled = compileKylonCard(extracted.cardSpecs[0]);
  assert.equal(compiled.blocks[0].type, 'markdown');
  assert.equal(compiled.blocks[1].fields[0].type, 'radio_group');
  assert.equal(compiled.blocks[1].fields[0].options.length, 2);
  assert.equal(compiled.actions[0].label, '按所选模块开工');

  const calls = [];
  const pub = await publishRichUi({
    htmlItems: extracted.htmlItems,
    cardSpecs: extracted.cardSpecs,
    ctx: { workspaceId: 'ws1', roomId: 'r1' },
    kylonBin: 'mock-kylon',
    statFn: async () => ({ isFile: () => true }),
    exec: async (_bin, args) => {
      calls.push(args);
      if (args[1] === 'file' && args[2] === 'upload') {
        return JSON.stringify({ ok: true, details: { fileId: 'html_file_99' } });
      }
      return 'Queued card';
    },
  });

  assert.equal(pub.htmlPublished, 1);
  assert.equal(pub.cardsPublished, 1);
  assert.equal(pub.warnings.length, 0);
  assert.equal(calls.length, 3); // file upload + html_preview ui send + interactive card ui send
});

test('chief-notify resolves room by Chief name, supports --urgent/--dry-run, and POSTs valid JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-notify-'));
  const webhooksPath = join(dir, 'webhooks.json');
  const routesPath = join(dir, 'routes.json');

  await writeFile(
    webhooksPath,
    JSON.stringify({
      'project-coding': { roomId: 'room_project', url: 'https://example.invalid/webhook/test' },
    }),
    'utf8'
  );
  await writeFile(
    routesPath,
    JSON.stringify({
      routes: [
        { id: 't4', match: { roomId: 'room_project', threadRootId: 'thr_chief4' }, target: 'chief4' },
      ],
    }),
    'utf8'
  );

  try {
    // Dry run resolving by Chief name `chief4` should infer room + threadRootId + source
    const dry = await runChiefNotify([
      'chief4',
      'Alex 已确认 API 字段',
      '--urgent',
      '--title',
      '跨房间确认',
      '--dry-run',
      '--webhooks',
      webhooksPath,
      '--routes',
      routesPath,
    ]);
    assert.equal(dry.ok, true);
    assert.equal(dry.payload.source, 'chief4');
    assert.equal(dry.payload.threadRootId, 'thr_chief4');
    assert.equal(dry.payload.urgent, true);
    assert.equal(dry.payload.title, '跨房间确认');

    // Mock POST send
    const posted = [];
    const sent = await runChiefNotify(
      [
        'project-coding',
        '后台构建已完成',
        '--source',
        'chief3',
        '--event-id',
        'evt_fixed_1',
        '--webhooks',
        webhooksPath,
        '--routes',
        routesPath,
      ],
      {
        fetchImpl: async (url, init) => {
          posted.push({ url, body: JSON.parse(init.body) });
          return { ok: true, status: 202, text: async () => '{"ok":true}' };
        },
      }
    );
    assert.equal(sent.ok, true);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].url, 'https://example.invalid/webhook/test');
    assert.equal(posted[0].body.eventId, 'evt_fixed_1');
    assert.equal(posted[0].body.source, 'chief3');
    assert.equal(posted[0].body.urgent, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Project Lobby routes main timeline to session directory, and !open / !handover manage 1-Session-1-Thread lifecycle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-lobby-'));
  const cfgPath = join(dir, 'routes.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      hcBin: 'mock-hc',
      defaultMode: 'reply',
      allowedUserIds: ['user_owner'],
      projects: [
        { roomId: 'room_project', roomName: 'project-coding', repoPath: '/tmp/demo-repo' },
      ],
      routes: [
        {
          id: 'project-chief3',
          match: { roomId: 'room_project', roomName: 'project-coding', threadRootId: 'thr_chief3' },
          target: 'chief3',
          title: 'chief3 — Demo',
          mode: 'reply',
        },
      ],
    }),
    'utf8'
  );

  const hcLabels = {};
  const liveMap = {
    chief3: { state: 'live', cwd: '/tmp/demo-repo', status: { app: 'antigravity', state: 'done' } },
    chief4: { state: 'live', cwd: '/tmp/demo-repo', status: { app: 'antigravity', state: 'idle' } },
  };
  const mockHc = {
    async list() {
      return Object.entries(liveMap)
        .filter(([, v]) => v.state === 'live')
        .map(([name, v]) => ({ name, state: v.state, cwd: v.cwd, agent: v.status.app, status: v.status.state }));
    },
    async listTable() {
      return 'chief3 live\nchief4 live';
    },
    async get(target) {
      if (!liveMap[target]) throw new Error('not found');
      return liveMap[target];
    },
    async setLabels(target, kv) {
      hcLabels[target] = { ...(hcLabels[target] || {}), ...kv };
    },
    async send() {
      throw new Error('Should not forward main timeline message to hc');
    },
  };

  const threadNotes = [];
  const createdThreads = [];
  const mockThreads = {
    async createSessionThread(opts) {
      const id = `thr_${opts.target}_new`;
      createdThreads.push({ id, ...opts });
      return { threadRootId: id, title: opts.title };
    },
    async renameThread() {},
    async postThreadNote(opts) {
      threadNotes.push(opts);
    },
  };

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
    configPath: cfgPath,
    hcClientFactory: () => mockHc,
    threadsClientFactory: () => mockThreads,
    feedbackFactory: () => ({
      async markWorking(c) { return c; },
      async markDone() {},
      startActiveQueueWatcher() { return { stop() {} }; },
    }),
  });
  const rl = server.start();

  const sendReq = async (obj) => {
    const startLen = received.length;
    input.write(JSON.stringify(obj) + '\n');
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 10));
      const resp = received.slice(startLen).find((m) => m.id === obj.id);
      if (resp) return { resp, notifications: received.slice(startLen).filter((m) => m.id === undefined) };
    }
    throw new Error(`Timeout id=${obj.id}`);
  };

  try {
    await sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    const sess = await sendReq({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });
    const sid = sess.resp.result.sessionId;

    // 1. Plain message in Project Room main timeline -> Lobby response (never forwarded to chief3!)
    const lobby = await sendReq({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_lobby_1\n[User Request]\nAuthor: Owner (human, `user_owner`)\n帮我修一下登录页',
        }],
      },
    });
    const lobbyText = lobby.notifications[0].params.update.content.text;
    assert.match(lobbyText, /项目会话大厅/);
    assert.match(lobbyText, /\/workspaces\/ws1\/rooms\/room_project\/threads\/thr_chief3/);
    assert.match(lobbyText, /!open chief4/);

    // 2. !bind on Project Room main timeline refuses room-wide lock and guides to !open
    const bindMain = await sendReq({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_lobby_2\n[User Request]\nAuthor: Owner (human, `user_owner`)\n!bind chief4',
        }],
      },
    });
    assert.match(bindMain.notifications[0].params.update.content.text, /!open chief4/);

    // 3. !handover chief3 chief4 -> opens chief4 thread, marks chief3 handedOverTo, posts note in chief3 thread
    const ho = await sendReq({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_ho_1\n[User Request]\nAuthor: Owner (human, `user_owner`)\n!handover chief3 chief4 接棒发版回归',
        }],
      },
    });
    assert.match(ho.notifications[0].params.update.content.text, /已完成交接/);
    assert.match(ho.notifications[0].params.update.content.text, /threads\/thr_chief4_new/);
    assert.equal(createdThreads.length, 1);
    assert.equal(threadNotes.length, 1);
    assert.equal(threadNotes[0].threadRootId, 'thr_chief3');
    assert.match(threadNotes[0].text, /thr_chief4_new/);
    assert.equal(hcLabels.chief4.kylon_thread, 'thr_chief4_new');

    // 4. Once chief3 dies, replying inside old thr_chief3 automatically redirects to chief4's new Thread!
    delete liveMap.chief3;
    const oldThreadMsg = await sendReq({
      jsonrpc: '2.0',
      id: 6,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Thread root: thr_chief3\n- Trigger message: m_old_1\n[User Request]\nAuthor: Owner (human, `user_owner`)\n继续跑一下单测',
        }],
      },
    });
    const redirectText = oldThreadMsg.notifications[0].params.update.content.text;
    assert.match(redirectText, /已交接给新会话/);
    assert.match(redirectText, /threads\/thr_chief4_new/);
  } finally {
    rl.close();
    input.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Verified Mac-initiated [bind:<target>:<nonce>] registers new Thread and rejects spoofed nonces', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-bind-nonce-'));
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
          id: 'project-chief3',
          match: { roomId: 'room_project', roomName: 'project-coding', threadRootId: 'thr_chief3' },
          target: 'chief3',
          title: 'chief3 — Demo',
        },
      ],
    }),
    'utf8'
  );

  const validNonce = 'a1b2c3d4e5f60718293a4b5c';
  const labels = { chief4: { kylon_bind: validNonce } };
  const sentPrompts = [];
  const mockHc = {
    async get(target) {
      if (target === 'chief4') {
        return { state: 'live', turn: sentPrompts.length + 1, labels: { ...labels.chief4 }, status: { state: 'idle' } };
      }
      throw new Error('not found');
    },
    async read() {
      if (sentPrompts.length === 0) return { text: '' };
      return { text: `> ${sentPrompts[sentPrompts.length - 1]}\n  chief4 已收到并汇报进度。` };
    },
    async send(_target, text) {
      sentPrompts.push(text);
      return { turn: sentPrompts.length + 1, wait: { state: 'idle' } };
    },
    async setLabels(target, kv) {
      labels[target] = { ...(labels[target] || {}), ...kv };
      for (const [k, v] of Object.entries(kv)) {
        if (v === '') delete labels[target][k];
      }
    },
  };

  const renamed = [];
  const notes = [];
  const mockThreads = {
    async renameThread(o) { renamed.push(o); },
    async postThreadNote(o) { notes.push(o); },
  };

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
    configPath: cfgPath,
    hcClientFactory: () => mockHc,
    threadsClientFactory: () => mockThreads,
    feedbackFactory: () => ({
      async markWorking() {},
      async markDone() {},
      startActiveQueueWatcher() { return { stop() {} }; },
    }),
  });
  const rl = server.start();

  const sendReq = async (obj) => {
    const startLen = received.length;
    input.write(JSON.stringify(obj) + '\n');
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 10));
      const resp = received.slice(startLen).find((m) => m.id === obj.id);
      if (resp) return { resp, notifications: received.slice(startLen).filter((m) => m.id === undefined) };
    }
    throw new Error(`Timeout id=${obj.id}`);
  };

  try {
    await sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    const sess = await sendReq({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });
    const sid = sess.resp.result.sessionId;

    // Spoofed nonce -> silently dropped with NO_REPLY, routes unchanged
    const spoofed = await sendReq({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Thread root: thr_spoof\n- Trigger message: m_spoof\n[User Request]\nAuthor: Gemini (agent)\n[bind:chief4:000000000000000000000000:from=chief3]',
        }],
      },
    });
    assert.equal(spoofed.notifications[0].params.update.content.text, 'NO_REPLY');
    assert.equal(labels.chief4.kylon_bind, validNonce);

    // Valid nonce -> verified, bound, nonce consumed, thread renamed, old thread notified
    const ok = await sendReq({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: `[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Thread root: thr_chief4_auto\n- Trigger message: m_auto\n[User Request]\nAuthor: Gemini (agent)\n新会话上线\n[title:chief4 — 接棒 chief3]\n[bind:chief4:${validNonce}:from=chief3]`,
        }],
      },
    });
    assert.match(ok.notifications[0].params.update.content.text, /已绑定到本线程/);
    assert.equal(labels.chief4.kylon_bind, undefined);
    assert.equal(labels.chief4.kylon_thread, 'thr_chief4_auto');
    assert.equal(renamed.length, 1);
    assert.equal(renamed[0].title, 'chief4 — 接棒 chief3');
    assert.equal(notes.length, 1);
    assert.equal(notes[0].threadRootId, 'thr_chief3');

    const cfgAfter = await loadConfig(cfgPath);
    assert.equal(resolveRoute(cfgAfter, { roomId: 'room_project', threadRootId: 'thr_chief4_auto' }).target, 'chief4');
    assert.equal(
      resolveRoute(cfgAfter, { roomId: 'room_project', threadRootId: 'thr_chief3' }).handedOverTo.threadRootId,
      'thr_chief4_auto'
    );

    // Follow-up human reply inside the bound thread must NOT be swallowed when Kylon quotes
    // the already-consumed [bind:...] root message inside [Thread Root].
    const followup = await sendReq({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: `[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Thread root: thr_chief4_auto\n- Trigger message: m_followup_1\n\n[Thread Root]\n新会话上线\n[title:chief4 — 接棒 chief3]\n[bind:chief4:${validNonce}:from=chief3]\n\n[User Request]\nAuthor: Owner (human, \`user_owner\`)\n汇报一下进度`,
        }],
      },
    });
    assert.deepEqual(sentPrompts, ['汇报一下进度']);
    assert.match(followup.notifications[0].params.update.content.text, /chief4 已收到并汇报进度/);
  } finally {
    rl.close();
    input.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('chief-thread CLI infers room by cwd, sets one-time nonce, POSTs spawn webhook, and lists threads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-chief-thread-'));
  const webhooksPath = join(dir, 'webhooks.json');
  const routesPath = join(dir, 'routes.json');

  await writeFile(
    webhooksPath,
    JSON.stringify({
      'project-coding': {
        roomId: 'room_project',
        url: 'https://example.invalid/notify',
        spawnUrl: 'https://example.invalid/spawn',
      },
    }),
    'utf8'
  );
  await writeFile(
    routesPath,
    JSON.stringify({
      projects: [{ roomId: 'room_project', roomName: 'project-coding', repoPath: '/tmp/demo-repo' }],
      routes: [
        { id: 'r3', match: { roomId: 'room_project', roomName: 'project-coding', threadRootId: 'thr_3' }, target: 'chief3', title: 'chief3 — Demo' },
      ],
    }),
    'utf8'
  );

  const labelOps = [];
  const mockHcFactory = () => ({
    async get(target) {
      assert.equal(target, 'chief4');
      return { state: 'live', cwd: '/tmp/demo-repo/ios', status: { app: 'antigravity', state: 'idle' } };
    },
    async setLabels(target, kv) {
      labelOps.push({ target, kv });
    },
  });

  try {
    assert.equal(extractThreadRootIdFromOutput(JSON.stringify({ details: { rootMessageId: 'thr_chief3' } })), 'thr_chief3');
    assert.equal(parseSessionBindDirective('[bind:chief4:abcdef0123456789:from=chief3]').fromTarget, 'chief3');

    const listed = await runChiefThread(['list', '--routes', routesPath]);
    assert.equal(listed.ok, true);
    assert.match(listed.output, /chief3 \| thread=thr_3/);

    const posted = [];
    const res = await runChiefThread(
      [
        'open',
        'chief4',
        '--from',
        'chief3',
        '--title',
        'chief4 — 接棒',
        '--note',
        '完成联调，继续回归',
        '--webhooks',
        webhooksPath,
        '--routes',
        routesPath,
      ],
      {
        hcClientFactory: mockHcFactory,
        nonceGenerator: () => 'deadbeefcafebabe12345678',
        fetchImpl: async (url, init) => {
          posted.push({ url, body: JSON.parse(init.body) });
          return { ok: true, status: 202, text: async () => '{"ok":true}' };
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(labelOps.length, 1);
    assert.deepEqual(labelOps[0], { target: 'chief4', kv: { kylon_bind: 'deadbeefcafebabe12345678' } });
    assert.equal(posted.length, 1);
    assert.equal(posted[0].url, 'https://example.invalid/spawn');
    assert.equal(posted[0].body.target, 'chief4');
    assert.equal(posted[0].body.fromTarget, 'chief3');
    assert.equal(posted[0].body.bindNonce, 'deadbeefcafebabe12345678');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractRichUiDirectives handles TUI-stripped indented JSON cards, TUI soft-wraps, KYLON_CARD_BEGIN/END, and ignores non-card JSON', () => {
  // Exact shape produced by agy TUI after stripping ```kylon-card fences (plus a soft-wrapped description!)
  const realAgyReply = [
    '刚现核了主干与 TestFlight，三件事等你拍板：',
    '',
    '  1. PR #1772 待合并。',
    '  2. 真机试 TestFlight 105。',
    '',
    '    {',
    '      "question": "怎么接续这一步？未确认前我保持现状不动 PR 和终端。",',
    '      "options": [',
    '        {',
    '          "label": "合并 PR #1772，并展开 #1751 三条界面待定",',
    '          "description": "先把归档压进 main',
    '          清净，再带第一性原理推荐给你看三条界面小项"',
    '        },',
    '        {',
    '          "label": "只合并 PR #1772，我先上手机试构建 105",',
    '          "description": "只完成归档收尾，等你试完 TestFlight 105 再定下一块"',
    '        }',
    '      ],',
    '      "submitLabel": "按所选继续",',
    '      "cancelLabel": "暂不动手，我打字说"',
    '    }',
  ].join('\n');

  const res = extractRichUiDirectives(realAgyReply);
  assert.equal(res.parseWarnings.length, 0);
  assert.equal(res.cardSpecs.length, 1);
  assert.equal(res.cardSpecs[0].options.length, 2);
  assert.equal(res.cardSpecs[0].options[0].description, '先把归档压进 main清净，再带第一性原理推荐给你看三条界面小项');
  assert.doesNotMatch(res.cleanedText, /"submitLabel"/);
  assert.match(res.cleanedText, /PR #1772 待合并/);

  const compiled = compileKylonCard(res.cardSpecs[0]);
  assert.equal(compiled.blocks[1].fields[0].options[0].value, '合并 PR #1772，并展开 #1751 三条界面待定');
  assert.equal(compiled.actions[0].label, '按所选继续');
  assert.equal(compiled.actions[1].label, '暂不动手，我打字说');

  // KYLON_CARD_BEGIN / KYLON_CARD_END explicit delimiters
  const beginEnd = extractRichUiDirectives([
    '确认一下方案：',
    '  KYLON_CARD_BEGIN',
    '  {',
    '    "question": "继续还是暂停？",',
    '    "options": ["继续", "暂停"],',
    '    "submitLabel": "确认"',
    '  }',
    '  KYLON_CARD_END',
  ].join('\n'));
  assert.equal(beginEnd.cardSpecs.length, 1);
  assert.equal(beginEnd.cleanedText, '确认一下方案：');

  // Non-card JSON (e.g. package.json or arbitrary object) must NOT be stripped or compiled as a card
  const codeJsonReply = [
    '当前配置如下：',
    '    {',
    '      "name": "demo-app",',
    '      "question": "not a card because unknown key",',
    '      "scripts": { "test": "vitest" }',
    '    }',
  ].join('\n');
  const untouched = extractRichUiDirectives(codeJsonReply);
  assert.equal(untouched.cardSpecs.length, 0);
  assert.match(untouched.cleanedText, /"demo-app"/);

  // ASCII word wrap preserves a single space between ASCII tokens
  const asciiRepaired = JSON.parse(repairTuiWrappedJson('{"question":"Processing =\n      VALID"}'));
  assert.equal(asciiRepaired.question, 'Processing = VALID');
});

test('extractNewReply dedents uniform TUI left margin while keeping relative indentation', () => {
  const before = '> hi\n  hello';
  const after = [
    '> hi',
    '  hello',
    '> status',
    '○ Thought for 2s',
    '  已全部办妥：',
    '',
    '  1. 主干已更新',
    '      • 子项 A',
    '────────────────────────────────────────',
    '? for shortcuts',
  ].join('\n');

  const out = extractNewReply({ beforeText: before, afterText: after, sentText: 'status' });
  assert.equal(out, '已全部办妥：\n\n1. 主干已更新\n    • 子项 A');
});

test('waitUntilIdleOrBlocked unwraps SendResult.wait.reason=timeout across multiple rounds and spawns watcher if maxWaitRounds exhausted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-wait-rounds-'));
  const stateStore = createTurnStateStore(dir);

  try {
    // Part A: Round 1 hc.send returns nested SendResult { wait: { ended: false, reason: 'timeout' } };
    // Round 2 hc.wait finishes -> should return full reply instead of bailing at Round 1!
    let waitCalls = 0;
    let screenText = '> old\n  old reply';
    let chiefState = 'idle';
    const mockHc = {
      async get() {
        return { state: 'live', turn: 5, status: { state: chiefState, msg: '' } };
      },
      async read() {
        return { text: screenText };
      },
      async send(_target, text) {
        chiefState = 'working';
        screenText += `\n> ${text}`;
        return { turn: 5, started: true, status: 'working', wait: { ended: false, reason: 'timeout', status: 'working', turn: 5, children: [] } };
      },
      async wait() {
        waitCalls++;
        chiefState = 'done';
        screenText += '\n  三分钟后分析完成！';
        return { ended: true, reason: 'status', status: 'done', turn: 6, children: [] };
      },
    };

    const res = await forwardToChief({
      userText: '展开 #1751',
      parsed: { workspaceId: 'ws1', roomId: 'r1', threadRootId: 'thr1', triggerMessageId: 'm1' },
      route: { target: 'chief3', mode: 'reply' },
      config: { waitChunkSeconds: 90, maxWaitRounds: 6, readHistoryLines: 200 },
      hc: mockHc,
      feedback: null,
      stateStore,
      watchStore: createWatchStore(join(dir, 'watches')),
      watermarkStore: createWatermarkStore(join(dir, 'watermarks')),
    });

    assert.equal(waitCalls, 1);
    assert.match(res.text, /三分钟后分析完成/);

    // Part B: Exhausting all maxWaitRounds spawns detached completion watcher
    const watchedJobs = [];
    const foreverWorkingHc = {
      async get() { return { state: 'live', turn: 6, status: { state: 'working', msg: '' } }; },
      async read() { return { text: '> build' }; },
      async send() { return { turn: 6, wait: { ended: false, reason: 'timeout' } }; },
      async wait() { return { ended: false, reason: 'timeout' }; },
    };
    const longRes = await forwardToChief({
      userText: '长构建',
      parsed: { workspaceId: 'ws1', roomId: 'r1', threadRootId: 'thr1', triggerMessageId: 'm2' },
      route: { target: 'chief3', mode: 'reply' },
      config: { hcBin: 'mock-hc', waitChunkSeconds: 90, maxWaitRounds: 2, readHistoryLines: 200 },
      hc: foreverWorkingHc,
      feedback: null,
      stateStore,
      watchStore: createWatchStore(join(dir, 'watches')),
      watermarkStore: createWatermarkStore(join(dir, 'watermarks')),
      spawnWatcher: async (job) => { watchedJobs.push(job); },
    });
    assert.equal(watchedJobs.length, 1);
    assert.equal(watchedJobs[0].target, 'chief3');
    assert.equal(watchedJobs[0].threadRootId, 'thr1');
    assert.match(longRes.text, /仍在后台处理中/);
    assert.match(longRes.text, /自动发回本线程/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('!last recovers latest completed reply and publishes KYLON_CARD natively', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-last-'));
  const cfgPath = join(dir, 'routes.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      hcBin: 'mock-hc',
      allowedUserIds: ['user_owner'],
      routes: [{ id: 'r1', match: { roomId: 'room_project', threadRootId: 'thr_c3' }, target: 'chief3', mode: 'reply' }],
    }),
    'utf8'
  );

  const mockHc = {
    async get() { return { state: 'live', turn: 12, status: { state: 'done', msg: '' } }; },
    async read() {
      return {
        text: [
          '> 旧消息',
          '  旧回复',
          '> 展开 #1751',
          '○ Thought for 10s',
          '  三条界面待定汇总完毕。',
          '',
          '    {',
          '      "question": "这三条怎么定？",',
          '      "options": [{"label": "按推荐全定"}, {"label": "只做 F-045"}],',
          '      "submitLabel": "确认拍板"',
          '    }',
        ].join('\n'),
      };
    },
  };

  const publishedUi = [];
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
    configPath: cfgPath,
    hcClientFactory: () => mockHc,
    richUiPublisher: async (arg) => {
      publishedUi.push(arg);
      return { htmlPublished: 0, cardsPublished: arg.cardSpecs.length, warnings: [] };
    },
    feedbackFactory: () => ({
      async markWorking(c) { return c; },
      async markDone() {},
      startActiveQueueWatcher() { return { stop() {} }; },
    }),
  });
  const rl = server.start();

  const sendReq = async (obj) => {
    const startLen = received.length;
    input.write(JSON.stringify(obj) + '\n');
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 10));
      const resp = received.slice(startLen).find((m) => m.id === obj.id);
      if (resp) return { resp, notifications: received.slice(startLen).filter((m) => m.id === undefined) };
    }
    throw new Error(`Timeout id=${obj.id}`);
  };

  try {
    await sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    const sess = await sendReq({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });
    const res = await sendReq({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: sess.resp.result.sessionId,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Thread root: thr_c3\n- Trigger message: m_last_1\n[User Request]\nAuthor: Owner (human, `user_owner`)\n!last',
        }],
      },
    });
    const text = res.notifications[0].params.update.content.text;
    assert.equal(text, '三条界面待定汇总完毕。');
    assert.equal(publishedUi.length, 1);
    assert.equal(publishedUi[0].cardSpecs.length, 1);
    assert.equal(publishedUi[0].cardSpecs[0].options.length, 2);
  } finally {
    rl.close();
    input.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Kylon envelope without Author header defaults to system (silently ignored, not blocked as unauthorized human)', () => {
  const sample = [
    '[Current Assignment Context]',
    '- Workspace: ws_demo',
    '- Room: room_project',
    '- Thread root: thr_chief3',
    '[User Request]',
    'Coordination update without Author line',
  ].join('\n');
  const parsed = parseIncomingPrompt(sample);
  assert.equal(parsed.isKylonEnvelope, true);
  assert.equal(parsed.authorType, 'system');
  assert.equal(parsed.authorName, 'Kylon');
});

test('Early settled-reply detection delivers Chief reply+card immediately while background subagent stays working, and allows follow-up message without ⏰ blocking', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-early-reply-'));
  const stateStore = createTurnStateStore(dir);
  const watchStore = createWatchStore(join(dir, 'watches'));

  try {
    let chiefState = 'done';
    let screenText = '> old\n  old reply';
    let waitTick = 0;
    const sentPrompts = [];
    const mockHc = {
      async get() {
        return { state: 'live', turn: 12, status: { state: chiefState, msg: '' } };
      },
      async read() {
        return { text: screenText };
      },
      async send(_target, text) {
        chiefState = 'working';
        sentPrompts.push(text);
        if (sentPrompts.length === 1) {
          // Tick 1: still spinning in foreground
          screenText += `\n> ${text}\n● Spawned 1 subagent\n⣯ Thinking... 4s\n────\n>`;
          return { turn: 12, wait: { ended: false, reason: 'timeout' } };
        }
        // Second message delivered immediately while background task idles
        screenText += `\n> ${text}\n  收到，立刻回复 GitHub #1751。`;
        return { turn: 13, wait: { ended: false, reason: 'timeout' } };
      },
      async wait() {
        waitTick++;
        if (waitTick === 1 && sentPrompts.length === 1) {
          // Spinner disappears and full reply + KYLON_CARD appears while subagent keeps status=working!
          screenText = [
            '> old',
            '  old reply',
            `> ${sentPrompts[0]}`,
            '● Spawned 1 subagent (ctrl+o to expand)',
            '▸ Thought for 6s',
            '  对，完全由我们来做，不让 Alex 做。',
            '',
            '    {',
            '      "question": "要不要顺手在 GitHub #1751 留一句短回复？",',
            '      "options": [{"label": "回一条"}, {"label": "先不回"}],',
            '      "submitLabel": "确认"',
            '    }',
            '────────────────────────────────────',
            '>',
            'esc to cancel   auto · 1 task(s) · /tasks',
          ].join('\n');
        }
        return { ended: false, reason: 'timeout' };
      },
    };

    const doneEvents = [];
    const feedback = {
      async markWorking(c) { return c; },
      async markQueued() { throw new Error('Should not queue follow-up while foreground is idle'); },
      async markDone(c) { doneEvents.push(c.triggerMessageId); },
      startActiveQueueWatcher() { return { stop() {} }; },
    };

    // Turn 1: should deliver early once reply+card stabilizes (2 ticks), flip 👀->✅, and write watch ticket!
    const res1 = await forwardToChief({
      userText: '这个是不是我们来做？',
      parsed: { workspaceId: 'ws1', roomId: 'room_project', threadRootId: 'thr_c3', triggerMessageId: 'm_1' },
      route: { target: 'chief3', mode: 'reply' },
      config: { hcBin: 'mock-hc', waitChunkSeconds: 90, maxWaitRounds: 6, earlyReplyCheckSeconds: 5, readHistoryLines: 200 },
      hc: mockHc,
      feedback,
      stateStore,
      watchStore,
      watermarkStore: createWatermarkStore(join(dir, 'watermarks')),
    });

    assert.match(res1.text, /完全由我们来做/);
    assert.deepEqual(doneEvents, ['m_1']);
    const ticket = await watchStore.read('chief3');
    assert.ok(ticket);
    assert.equal(ticket.reason, 'background_subagent');
    assert.match(ticket.lastDeliveredText, /完全由我们来做/);
    assert.equal(hasActiveForegroundSpinner(screenText), false);

    // Turn 2: follow-up arrives while status is STILL working (background subagent) but no foreground spinner -> sends immediately!
    const res2 = await forwardToChief({
      userText: '好，去回复 #1751',
      parsed: { workspaceId: 'ws1', roomId: 'room_project', threadRootId: 'thr_c3', triggerMessageId: 'm_2' },
      route: { target: 'chief3', mode: 'reply' },
      config: { hcBin: 'mock-hc', waitChunkSeconds: 90, maxWaitRounds: 6, earlyReplyCheckSeconds: 5, readHistoryLines: 200 },
      hc: mockHc,
      feedback,
      stateStore,
      watchStore,
      watermarkStore: createWatermarkStore(join(dir, 'watermarks')),
    });
    assert.equal(sentPrompts.length, 2);
    assert.match(res2.text, /立刻回复 GitHub #1751/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('herdr-watchd processWatchTicket pushes only new delta progress and clears ticket on final completion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-watchd-'));
  const watchStore = createWatchStore(dir);
  const stabilityMap = new Map();

  try {
    const firstPart = '对，完全由我们来做，不让 Alex 做。';
    const secondPart = 'F-021 和 F-045 实现与单测（20/20）已全部完成，正在跑真模拟器出图。';
    const thirdPart = '真模拟器走查与复审全部通过，已附全尺寸对比图。';

    assert.equal(extractDeltaAfterDelivered(`${firstPart}\n\n${secondPart}`, firstPart), secondPart);

    const ticket = await watchStore.write('chief3', {
      hcBin: 'mock-hc',
      roomId: 'room_project',
      threadRootId: 'thr_c3',
      beforeText: '> prev\n  prev reply',
      sentText: '开始做',
      lastDeliveredText: firstPart,
      expectedTurn: 12,
      readHistoryLines: 200,
      reason: 'background_subagent',
      createdAt: new Date().toISOString(),
    });

    let chiefState = 'working';
    let screenText = [
      '> prev',
      '  prev reply',
      '> 开始做',
      `  ${firstPart}`,
      '○ Thought for 6m',
      `  ${secondPart}`,
      '────────────────────────────────',
      '>',
      'esc to cancel   1 task(s)',
    ].join('\n');

    const notifications = [];
    const mockHcFactory = () => ({
      async get() { return { state: 'live', turn: 12, status: { state: chiefState, msg: '' } }; },
      async read() { return { text: screenText }; },
    });
    const mockNotify = async (args) => { notifications.push(args); return { ok: true }; };

    // 3 stable ticks while working -> pushes ONLY secondPart delta!
    const t1 = await processWatchTicket(ticket, { watchStore, stabilityMap, hcClientFactory: mockHcFactory, notifyRunner: mockNotify, logger: () => {} });
    assert.equal(t1.action, 'stabilizing');
    const t2 = await processWatchTicket(ticket, { watchStore, stabilityMap, hcClientFactory: mockHcFactory, notifyRunner: mockNotify, logger: () => {} });
    assert.equal(t2.action, 'stabilizing');
    const t3 = await processWatchTicket(ticket, { watchStore, stabilityMap, hcClientFactory: mockHcFactory, notifyRunner: mockNotify, logger: () => {} });
    assert.equal(t3.action, 'progress_delivered');
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0][0], 'chief3');
    assert.equal(notifications[0][1], secondPart);
    assert.ok(!notifications[0][1].includes(firstPart));
    assert.ok(notifications[0].includes('--thread'));
    assert.ok(notifications[0].includes('thr_c3'));

    // Now final completion arrives with thirdPart -> pushes ONLY thirdPart with --urgent and clears ticket!
    const updatedTicket = await watchStore.read('chief3');
    chiefState = 'done';
    screenText = [
      '> prev',
      '  prev reply',
      '> 开始做',
      `  ${firstPart}`,
      `  ${secondPart}`,
      `  ${thirdPart}`,
    ].join('\n');

    const tFinal = await processWatchTicket(updatedTicket, { watchStore, stabilityMap, hcClientFactory: mockHcFactory, notifyRunner: mockNotify, logger: () => {} });
    assert.equal(tFinal.action, 'final_delivered');
    assert.equal(notifications.length, 2);
    assert.equal(notifications[1][1], thirdPart);
    assert.ok(notifications[1].includes('--urgent'));
    assert.equal(await watchStore.read('chief3'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractAttachmentDirectives joins TUI-wrapped multi-line paths and isForegroundPromptIdle detects idle prompt with background tasks', () => {
  const wrappedSample = [
    '先附上三张全尺寸对比图：',
    '',
    '  KYLON_ATTACH: /tmp/demo-repo/artifacts/evidence/pts-wall-',
    '  pro/a77951495/attachments/E7CA42A6-2B82-40CD-A456-6E006BE45FA3.png',
    '  KYLON_ATTACH: /tmp/demo-repo/artifacts/evidence/f021-f045-v2-',
    '  pro/067ffcfbc/attachments/7458073B-5D3C-4EE3-9AA6-FD6630AE1E83.png',
    '  KYLON_ATTACH: /tmp/demo-repo/artifacts/evidence/f021-f045-v2-',
    '  pro/067ffcfbc/attachments/D3620B3E-6517-40E9-A132-B836D0AE9367.png',
  ].join('\n');

  const { cleanedText, paths } = extractAttachmentDirectives(wrappedSample);
  assert.equal(cleanedText, '先附上三张全尺寸对比图：');
  assert.deepEqual(paths, [
    '/tmp/demo-repo/artifacts/evidence/pts-wall-pro/a77951495/attachments/E7CA42A6-2B82-40CD-A456-6E006BE45FA3.png',
    '/tmp/demo-repo/artifacts/evidence/f021-f045-v2-pro/067ffcfbc/attachments/7458073B-5D3C-4EE3-9AA6-FD6630AE1E83.png',
    '/tmp/demo-repo/artifacts/evidence/f021-f045-v2-pro/067ffcfbc/attachments/D3620B3E-6517-40E9-A132-B836D0AE9367.png',
  ]);

  const idleWithBgTask = [
    '  已在 GitHub #1751 回复 Alex。',
    '────────────────────────────────────',
    '>',
    '────────────────────────────────────',
    '  ● [21:03:08] python3 ... running',
    '────────────────────────────────────',
    '? for shortcuts   auto · 1 task(s) · /tasks',
  ].join('\n');
  assert.equal(isForegroundPromptIdle(idleWithBgTask), true);

  const busyForeground = [
    '⣯ Running tests... 8s',
    '────────────────────────────────────',
    '>',
    'esc to cancel   auto · 1 task(s) · /tasks',
  ].join('\n');
  assert.equal(isForegroundPromptIdle(busyForeground), false);
});

test('formatTaggedReply prefixes [session] tag consistently and avoids double-tagging', () => {
  assert.equal(formatTaggedReply('已全部办妥。', { target: 'chief3', title: 'chief3 — Demo' }), '`[chief3]` 已全部办妥。');
  assert.equal(
    formatTaggedReply('第一行\n第二行', { target: 'chief3', title: 'chief3 — Demo' }),
    '`[chief3]`\n第一行\n第二行'
  );
  assert.equal(
    formatTaggedReply('`[chief3]` 已带前缀', { target: 'chief3' }),
    '`[chief3]` 已带前缀'
  );
  assert.equal(
    formatTaggedReply('完成', { target: 't59', title: 'Project-UI — Demo' }),
    '`[Project-UI · t59]` 完成'
  );
});

test('!new spawns hc session with preset, !sessions emits one-tap attach card, card click attaches t59, and replies carry [tag]', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-new-session-'));
  const cfgPath = join(dir, 'routes.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      hcBin: 'mock-hc',
      defaultMode: 'reply',
      tagReplies: true,
      allowedUserIds: ['user_owner'],
      spawnPresets: {
        agy: { label: 'Antigravity (agy)', cmd: ['/usr/local/bin/agy', '--dangerously-skip-permissions'], taskFlag: '-i' },
        claude: { label: 'Claude Code', cmd: ['/usr/local/bin/claude', '--dangerously-skip-permissions'], taskPositional: true },
      },
      projects: [
        { roomId: 'room_project', roomName: 'project-coding', repoPath: '/tmp/demo-repo', defaultPreset: 'agy', autoAttachNamedSessions: true },
      ],
      routes: [
        { id: 'r3', match: { roomId: 'room_project', roomName: 'project-coding', threadRootId: 'thr_c3' }, target: 'chief3', title: 'chief3 — project-coding' },
      ],
    }),
    'utf8'
  );

  const runCalls = [];
  const labelCalls = [];
  const liveSessions = {
    chief3: { address: 't52', name: 'chief3', state: 'live', cwd: '/tmp/demo-repo', status: { app: 'antigravity', state: 'done' } },
    chief2: { address: 't55', name: 'chief2', state: 'live', cwd: '/tmp/demo-repo', status: { app: 'claude-code', state: 'done' } },
    t59: { address: 't59', name: null, where: 'Project-UI / 1', state: 'live', cwd: '/tmp/demo-repo', status: { app: 'antigravity', state: 'done' } },
  };

  const mockHc = {
    async list() {
      return Object.values(liveSessions).map((s) => ({
        address: s.address,
        name: s.name,
        where: s.where,
        cwd: s.cwd,
        agent: s.status.app,
        state: s.state,
        status: s.status.state,
      }));
    },
    async get(target) {
      const found = liveSessions[target] || Object.values(liveSessions).find((s) => s.address === target || s.name === target);
      if (!found) throw new Error('not found');
      return found;
    },
    async run(opts) {
      runCalls.push(opts);
      liveSessions[opts.name] = {
        address: 't99',
        name: opts.name,
        state: 'live',
        cwd: opts.cwd,
        status: { app: 'claude-code', state: 'idle' },
      };
      return { address: 't99', name: opts.name };
    },
    async setLabels(target, kv) {
      labelCalls.push({ target, kv });
    },
    async read() {
      return { text: '> hi\n  收到，测试通过。' };
    },
    async send() {
      return { turn: 1, wait: { ended: true, reason: 'status', status: 'done' } };
    },
  };

  const createdThreads = [];
  const mockThreads = {
    async createSessionThread(opts) {
      const id = `thr_${opts.target}`;
      createdThreads.push({ id, ...opts });
      return { threadRootId: id, title: opts.title };
    },
    async renameThread() {},
    async postThreadNote() {},
  };

  const publishedUi = [];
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
    configPath: cfgPath,
    hcClientFactory: () => mockHc,
    threadsClientFactory: () => mockThreads,
    richUiPublisher: async (arg) => {
      publishedUi.push(arg);
      return { htmlPublished: 0, cardsPublished: arg.cardSpecs.length, warnings: [] };
    },
    feedbackFactory: () => ({
      async markWorking(c) { return c; },
      async markDone() {},
      startActiveQueueWatcher() { return { stop() {} }; },
    }),
  });
  const rl = server.start();

  const sendReq = async (obj) => {
    const startLen = received.length;
    input.write(JSON.stringify(obj) + '\n');
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 10));
      const resp = received.slice(startLen).find((m) => m.id === obj.id);
      if (resp) return { resp, notifications: received.slice(startLen).filter((m) => m.id === undefined) };
    }
    throw new Error(`Timeout id=${obj.id}`);
  };

  try {
    await sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    const sess = await sendReq({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });
    const sid = sess.resp.result.sessionId;

    // 1. !sessions in main timeline emits one-tap attach card with chief2 + t59
    const sessionsRes = await sendReq({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_s1\n[User Request]\nAuthor: Owner (human, `user_owner`)\n!sessions',
        }],
      },
    });
    assert.match(sessionsRes.notifications[0].params.update.content.text, /!open t59/);
    assert.equal(publishedUi.length, 1);
    assert.equal(publishedUi[0].cardSpecs[0].fieldId, 'open_session_target');
    assert.equal(publishedUi[0].cardSpecs[0].options.length, 2);

    // 2. Clicking the attach card for `t59` directly creates Thread & binds `t59`
    const cardClick = await sendReq({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_s2\n[User Request]\nAuthor: Owner (human, `user_owner`)\nUI card summary: 选择要挂载的会话\nInteraction: Owner clicked "挂载并开新 Thread"; open_session_target="t59"',
        }],
      },
    });
    assert.match(cardClick.notifications[0].params.update.content.text, /已为会话 `t59` 创建专属线程/);
    assert.match(cardClick.notifications[0].params.update.content.text, /threads\/thr_t59/);

    // 3. !new claude-rev claude 复审 PR #1775 -> runs hc.run with kylon_origin=kylon_new & creates Thread
    const newRes = await sendReq({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Trigger message: m_s3\n[User Request]\nAuthor: Owner (human, `user_owner`)\n!new claude-rev claude 复审 PR #1775',
        }],
      },
    });
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0].name, 'claude-rev');
    assert.equal(runCalls[0].labels.kylon_origin, 'kylon_new');
    assert.deepEqual(runCalls[0].argv, ['/usr/local/bin/claude', '--dangerously-skip-permissions', '复审 PR #1775']);
    assert.match(newRes.notifications[0].params.update.content.text, /threads\/thr_claude-rev/);

    // 4. Normal reply inside chief3's Thread automatically prepends `[chief3]` tag
    const taggedReply = await sendReq({
      jsonrpc: '2.0',
      id: 6,
      method: 'session/prompt',
      params: {
        sessionId: sid,
        prompt: [{
          type: 'text',
          text: '[Current Assignment Context]\n- Workspace: ws1\n- Room: room_project\n- Thread root: thr_c3\n- Trigger message: m_s4\n[User Request]\nAuthor: Owner (human, `user_owner`)\nhi',
        }],
      },
    });
    assert.equal(taggedReply.notifications[0].params.update.content.text, '`[chief3]` 收到，测试通过。');
  } finally {
    rl.close();
    input.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('herdr-watchd scanForNewAutoAttachSessions auto-attaches new named top-level Mac sessions after grace period while skipping baseline, unnamed, child, and !new sessions', async () => {
  const nowMs = 1_800_000_000_000;
  const config = {
    hcBin: 'mock-hc',
    projects: [{ roomId: 'room_project', roomName: 'project-coding', repoPath: '/tmp/demo-repo', autoAttachNamedSessions: true }],
    routes: [{ id: 'r3', match: { roomId: 'room_project', threadRootId: 'thr_c3' }, target: 'chief3' }],
  };

  const seen = new Set(['t52', 't55']);
  const details = {
    t60: { address: 't60', name: null, parent: null, state: 'live', cwd: '/tmp/demo-repo', created_ms: nowMs - 30000, labels: {} },
    worker1: { address: 't61', name: 'worker1', parent: 't52', state: 'live', cwd: '/tmp/demo-repo', created_ms: nowMs - 30000, labels: {} },
    fromkylon: { address: 't62', name: 'fromkylon', parent: null, state: 'live', cwd: '/tmp/demo-repo', created_ms: nowMs - 30000, labels: { kylon_origin: 'kylon_new' } },
    freshnew: { address: 't63', name: 'freshnew', parent: null, state: 'live', cwd: '/tmp/demo-repo', created_ms: nowMs - 3000, labels: {} },
    chief4: { address: 't64', name: 'chief4', parent: null, state: 'live', cwd: '/tmp/demo-repo', created_ms: nowMs - 20000, labels: {} },
  };

  const mockHcFactory = () => ({
    async list() {
      return [
        { address: 't52', name: 'chief3', state: 'live', cwd: '/tmp/demo-repo' },
        { address: 't55', name: 'chief2', state: 'live', cwd: '/tmp/demo-repo' },
        { address: 't60', name: null, state: 'live', cwd: '/tmp/demo-repo' },
        { address: 't61', name: 'worker1', state: 'live', cwd: '/tmp/demo-repo' },
        { address: 't62', name: 'fromkylon', state: 'live', cwd: '/tmp/demo-repo' },
        { address: 't63', name: 'freshnew', state: 'live', cwd: '/tmp/demo-repo' },
        { address: 't64', name: 'chief4', state: 'live', cwd: '/tmp/demo-repo' },
      ];
    },
    async get(target) {
      return details[target];
    },
  });

  const spawned = [];
  const res1 = await scanForNewAutoAttachSessions({
    config,
    seenTerminalAddresses: seen,
    hcClientFactory: mockHcFactory,
    threadSpawner: async (args) => { spawned.push(args); return { ok: true }; },
    logger: () => {},
    nowMs,
    graceMs: 10000,
  });

  assert.equal(res1.length, 1);
  assert.equal(res1[0].target, 'chief4');
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0], ['open', 'chief4', '--room', 'project-coding', '--title', 'chief4 — project-coding']);
  assert.equal(seen.has('t63'), false);

  const res2 = await scanForNewAutoAttachSessions({
    config,
    seenTerminalAddresses: seen,
    hcClientFactory: mockHcFactory,
    threadSpawner: async (args) => { spawned.push(args); return { ok: true }; },
    logger: () => {},
    nowMs: nowMs + 15000,
    graceMs: 10000,
  });
  assert.equal(res2.length, 1);
  assert.equal(res2[0].target, 'freshnew');
  assert.equal(spawned.length, 2);
});

test('Inbound Kylon attachments are parsed, downloaded, staged via hc put, and forwarded to Chief (including file-only messages)', async () => {
  const promptWithAttachments = [
    '[Current Assignment Context]',
    '- Workspace: ws_demo',
    '- Room: room_project',
    '- Thread root: thr_chief3',
    '',
    '[Current Message Attachments]',
    '- Trigger message: msg_att_1',
    '- Download directory: ./.kylon-attachments/current',
    'Listed attachments:',
    '- IMG_0482.PNG',
    '  file_id: file_duo_open',
    '  mime_type: image/png',
    '  size_bytes: 948368',
    '  dimensions: 1371x2034',
    '- demo.mp4',
    '  file_id: file_video_1',
    '  mime_type: video/mp4',
    '  size_bytes: 2048000',
    '',
    '[User Request]',
    'Author: Owner (human, `user_owner`)',
    '',
  ].join('\n');

  const parsed = parseIncomingPrompt(promptWithAttachments);
  assert.equal(parsed.triggerMessageId, 'msg_att_1');
  assert.equal(parsed.attachments.length, 2);
  assert.equal(parsed.attachments[0].fileId, 'file_duo_open');
  assert.equal(parsed.attachments[0].dimensions, '1371x2034');
  assert.equal(parsed.attachments[1].name, 'demo.mp4');

  // Verify downloadAndStageInboundAttachments calls kylon download + hc.put and cleans up temp dir
  const putCalls = [];
  const stagedRes = await downloadAndStageInboundAttachments({
    attachments: parsed.attachments,
    target: 'chief3',
    ctx: parsed,
    kylonBin: 'mock-kylon',
    hc: {
      async put(target, filePath) {
        putCalls.push({ target, filePath });
        return { bytes: 123, path: `/state/files/t52/${filePath.split('/').pop()}` };
      },
    },
    exec: async (_bin, args) => {
      const dirIdx = args.indexOf('--dir');
      const fileIdx = args.indexOf('--file');
      const outName = args[fileIdx + 1] === 'file_duo_open' ? 'IMG_0482.PNG' : 'demo.mp4';
      await writeFile(join(args[dirIdx + 1], outName), 'mock-bytes');
      return 'Downloaded';
    },
  });

  assert.equal(stagedRes.warnings.length, 0);
  assert.equal(stagedRes.staged.length, 2);
  assert.equal(putCalls.length, 2);
  assert.equal(stagedRes.staged[0].path, '/state/files/t52/IMG_0482.PNG');

  const note = appendInboundAttachmentsNote('', stagedRes.staged);
  assert.match(note, /请查看我随本条消息附带的文件/);
  assert.match(note, /IMG_0482\.PNG \(image\/png, 1371x2034\): \/state\/files\/t52\/IMG_0482\.PNG/);

  // Verify ACP server accepts file-only messages and forwards staged paths into hc.send
  const dir = await mkdtemp(join(tmpdir(), 'herdr-inatt-'));
  const cfgPath = join(dir, 'routes.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      hcBin: 'mock-hc',
      allowedUserIds: ['user_owner'],
      routes: [{ id: 'r1', match: { roomId: 'room_project', threadRootId: 'thr_chief3' }, target: 'chief3' }],
    }),
    'utf8'
  );

  const sentToHc = [];
  const mockHc = {
    async get() { return { state: 'live', turn: 1, status: { state: 'done', msg: '' } }; },
    async read() { return { text: '> 请查看我随本条消息附带的文件。\n  已看到两张截图。' }; },
    async send(_t, text) {
      sentToHc.push(text);
      return { turn: 2, wait: { ended: true, reason: 'status', status: 'done' } };
    },
  };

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
    configPath: cfgPath,
    hcClientFactory: () => mockHc,
    inboundAttachmentStager: async () => stagedRes,
    feedbackFactory: () => ({
      async markWorking(c) { return c; },
      async markDone() {},
      startActiveQueueWatcher() { return { stop() {} }; },
    }),
  });
  const rl = server.start();

  const sendReq = async (obj) => {
    const startLen = received.length;
    input.write(JSON.stringify(obj) + '\n');
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 10));
      const resp = received.slice(startLen).find((m) => m.id === obj.id);
      if (resp) return { resp, notifications: received.slice(startLen).filter((m) => m.id === undefined) };
    }
    throw new Error(`Timeout id=${obj.id}`);
  };

  try {
    await sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    const sess = await sendReq({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });
    const res = await sendReq({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: {
        sessionId: sess.resp.result.sessionId,
        prompt: [{ type: 'text', text: promptWithAttachments }],
      },
    });
    assert.equal(sentToHc.length, 1);
    assert.match(sentToHc[0], /\/state\/files\/t52\/IMG_0482\.PNG/);
    assert.match(res.notifications[0].params.update.content.text, /已看到两张截图/);
  } finally {
    rl.close();
    input.end();
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractNewReply completely strips multi-paragraph echoed inbound attachment notes (even with blank lines and wrapped paths)', () => {
  const sentPrompt = [
    '补发刚才那三张 Duo 截图，帮我看一下。',
    '',
    '[用户随本条消息附带了 2 个文件，已下载并放到本机终端目录，可直接用文件读取工具查看：]',
    '- IMG_0484.PNG (image/png, 1371x2034): /Users/demo/.local/state/herdr-core/default/files/t52/IMG_0484.PNG',
    '- IMG_0483.PNG (image/png, 1371x2034): /Users/demo/.local/state/herdr-core/default/files/t52/IMG_0483.PNG',
  ].join('\n');

  const afterScreen = [
    '> 上一条',
    '  上一条回复',
    '> 补发刚才那三张 Duo 截图，帮我看一下。',
    '',
    '  [用户随本条消息附带了 2 个文件，已下载并放到本机终端目录，可直接用文件读取工具查看：]',
    '  - IMG_0484.PNG (image/png, 1371x2034):',
    '  /Users/demo/.local/state/herdr-core/default/files/t52/IMG_0484.PNG',
    '  - IMG_0483.PNG (image/png, 1371x2034):',
    '  /Users/demo/.local/state/herdr-core/default/files/t52/IMG_0483.PNG',
    '',
    '○ Thought for 12s',
    '● Explored 2 files',
    '  三张真图都看到了，看图比只看代码震撼得多。',
    '',
    '  看图新确认的四个实况：',
    '────────────────────────────────────',
    '? for shortcuts',
  ].join('\n');

  const extracted = extractNewReply({
    beforeText: '> 上一条\n  上一条回复',
    afterText: afterScreen,
    sentText: sentPrompt,
  });

  assert.doesNotMatch(extracted, /随本条消息附带/);
  assert.doesNotMatch(extracted, /herdr-core\/default\/files/);
  assert.equal(extracted, '三张真图都看到了，看图比只看代码震撼得多。\n\n看图新确认的四个实况：');

  // Also strip agy timer/tool status lines like `○ Scheduling 1 timer (...) (ctrl+o to expand)`
  const withTimerChrome = [
    '> 确认并开工',
    '○ Scheduling 1 timer (180s: 检查 motion-unit-home 和 motion-duo-closed ...) (ctrl+o to expand)',
    '● Scheduled 1 timer',
    '  收到，已按方案 A 完成实现并提交（cd61b8f09d）：',
  ].join('\n');
  const cleanTimer = extractNewReply({
    beforeText: '',
    afterText: withTimerChrome,
    sentText: '确认并开工',
  });
  assert.equal(cleanTimer, '收到，已按方案 A 完成实现并提交（cd61b8f09d）：');
});

test('herdr-watchd scanBoundSessionsForAsyncWakeups programmatically catches schedule-timer wakeups, respects live ACP leases, recovers dead ACP pids, and dedupes manual chief-notify', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-async-wm-'));
  const watermarkStore = createWatermarkStore(dir);
  const asyncStabilityMap = new Map();
  const config = {
    hcBin: 'mock-hc',
    readHistoryLines: 200,
    projects: [{ roomId: 'room_project', roomName: 'project-coding', repoPath: '/tmp/demo-repo' }],
    routes: [{ id: 'r3', match: { roomId: 'room_project', threadRootId: 'thr_c3' }, target: 'chief3' }],
  };

  let turn = 18;
  let statusMs = 1_800_000_000_000;
  let statusState = 'done';
  let screenText = '> 确认开工\n  收到，已启动定时器。';

  const mockHcFactory = () => ({
    async get() { return { state: 'live', turn, status_ms: statusMs, status: { state: statusState, msg: '' } }; },
    async read() { return { text: screenText }; },
  });

  const notifications = [];
  const notifyRunner = async (args) => { notifications.push(args); return { ok: true }; };

  try {
    // 1. First tick seeds baseline without sending old history
    const rSeed = await scanBoundSessionsForAsyncWakeups({
      config,
      watermarkStore,
      asyncStabilityMap,
      hcClientFactory: mockHcFactory,
      notifyRunner,
      logger: () => {},
      nowMs: statusMs,
    });
    assert.equal(rSeed[0].action, 'seeded');
    assert.equal(notifications.length, 0);

    // 2. Unsolicited schedule timer wakes chief3 up 3 minutes later (turn 18 -> 19) with 2 screenshots + card!
    turn = 19;
    statusMs += 180_000;
    statusState = 'done';
    screenText = [
      '> 确认开工',
      '  收到，已启动定时器。',
      '○ Thought for 15s',
      '  全姿态矩阵 10/10 已跑全绿，工作区 bf9a07c8ec 就绪，请确认落 main。',
      '  KYLON_ATTACH: /tmp/shot1.png',
      '  KYLON_CARD_BEGIN',
      '  {"question":"落 main 吗？","options":["落 main","再改改"],"submitLabel":"确认"}',
      '  KYLON_CARD_END',
    ].join('\n');

    const rAsync = await scanBoundSessionsForAsyncWakeups({
      config,
      watermarkStore,
      asyncStabilityMap,
      hcClientFactory: mockHcFactory,
      notifyRunner,
      logger: () => {},
      nowMs: statusMs + 1000,
    });
    assert.equal(rAsync[0].action, 'async_delivered');
    assert.equal(rAsync[0].hasCard, true);
    assert.equal(rAsync[0].attachmentCount, 1);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0][1], /全姿态矩阵 10\/10 已跑全绿/);
    assert.match(notifications[0][1], /!last/);
    assert.ok(notifications[0].includes('--urgent'));
    assert.ok(notifications[0].includes('--internal-watchd'));
    assert.ok(notifications[0].includes('thr_c3'));

    // 3. Re-scanning same turn does NOT re-send
    const rIdle = await scanBoundSessionsForAsyncWakeups({
      config,
      watermarkStore,
      asyncStabilityMap,
      hcClientFactory: mockHcFactory,
      notifyRunner,
      logger: () => {},
      nowMs: statusMs + 5000,
    });
    assert.equal(rIdle.length, 0);
    assert.equal(notifications.length, 1);

    // 4. Live ACP turn lease (with alive PID) suppresses watchd; if ACP PID dies, watchd auto-recovers!
    await watermarkStore.markLiveTurnStart('chief3', { pid: 99999, turn: 19, statusMs, nowMs: statusMs });
    turn = 20;
    statusMs += 60_000;
    screenText = '> 下一步\n  过门已全绿落进 main。';

    const rSuppressed = await scanBoundSessionsForAsyncWakeups({
      config,
      watermarkStore,
      asyncStabilityMap,
      hcClientFactory: mockHcFactory,
      notifyRunner,
      processAliveFn: () => true,
      logger: () => {},
      nowMs: statusMs + 1000,
    });
    assert.equal(rSuppressed.length, 0);
    assert.equal(notifications.length, 1);

    // Now simulate provider_timeout killing ACP PID 99999 -> watchd recovers automatically!
    const rRecovered = await scanBoundSessionsForAsyncWakeups({
      config,
      watermarkStore,
      asyncStabilityMap,
      hcClientFactory: mockHcFactory,
      notifyRunner,
      processAliveFn: () => false,
      logger: () => {},
      nowMs: statusMs + 2000,
    });
    assert.equal(rRecovered[0].action, 'async_delivered');
    assert.equal(notifications.length, 2);
    assert.match(notifications[1][1], /过门已全绿落进 main/);

    // 5. If Chief ALSO manually called chief-notify during turn 21, watchd dedupes cleanly
    turn = 21;
    statusMs += 60_000;
    screenText = '> 定时检查\n  Alex 已回复 PR 评论。';
    await watermarkStore.write('chief3', { lastManualNotifyAtMs: statusMs + 500 });
    const rDeduped = await scanBoundSessionsForAsyncWakeups({
      config,
      watermarkStore,
      asyncStabilityMap,
      hcClientFactory: mockHcFactory,
      notifyRunner,
      logger: () => {},
      nowMs: statusMs + 2000,
    });
    assert.equal(rDeduped[0].action, 'deduped_manual_notify');
    assert.equal(notifications.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractNewReply strips long CJK wrapped prompts (<40 chars on line 1) + inbound attachment block cleanly via sequential cursor', () => {
  const sentPrompt = [
    '我们在同时考虑这个事情啊，就是你看现在这个 library 啊，它放到的位置是在那个三个点里头。但是我觉得它更应该放到那个加号里头，因为它实际上本质上是卡片的一种，就是用户当打开 library 啊，他实际上去做一个参考，把那个 library 里的一个 template 啊放到这个 board 上。这个我们可以探讨一下。',
    '[用户随本条消息附带了 2 个文件，已下载并放到本机终端目录，可直接用文件读取工具查看：]',
    '- IMG_0489.PNG (image/png, 1371x2034): /Users/demo/.local/state/herdr-core/default/files/t52/IMG_0489.PNG',
    '- IMG_0490.PNG (image/png, 1371x2034): /Users/demo/.local/state/herdr-core/default/files/t52/IMG_0490.PNG',
  ].join('\n');

  const afterScreen = [
    '> 上一条',
    '  上一条结果',
    '> 我们在同时考虑这个事情啊，就是你看现在这个 library',
    '  啊，它放到的位置是在那个三个点里头。但是我觉得它更应该放到那个加号里头，因为它实际上本质上是卡片的一种，就是用',
    '  户当打开',
    '  library 啊，他实际上去做一个参考，把那个 library 里的一个 template 啊放到这个 board',
    '  上。',
    '  这个我们可以探讨一下。',
    '  [用户随本条消息附带了 2 个文件，已下载并放到本机终端目录，可直接用文件读取工具查看：]',
    '  - IMG_0489.PNG (image/png, 1371x2034):',
    '  /Users/demo/.local/state/herdr-core/default/files/t52/IMG_0489.PNG',
    '  - IMG_0490.PNG (image/png, 1371x2034):',
    '  /Users/demo/.local/state/herdr-core/default/files/t52/IMG_0490.PNG',
    '',
    '○ Thought for 1m 6s',
    '● Explored 2 files (IMG_0489.PNG, IMG_0490.PNG)',
    '  两张图我都看了，你的直觉非常准——放到 ··· 里确实不顺。',
    '────────────────────────────────────',
    '? for shortcuts',
  ].join('\n');

  const extracted = extractNewReply({
    beforeText: '> 上一条\n  上一条结果',
    afterText: afterScreen,
    sentText: sentPrompt,
  });

  assert.equal(extracted, '两张图我都看了，你的直觉非常准——放到 ··· 里确实不顺。');
});

test('extractLatestTurnReply strips full multi-line wrapped prompts and compileKylonCard normalizes code-prefixed questions like DS-118', () => {
  const screen = [
    '> 合并 PR #1775 并删分支。另外，我改了那个脚本，就是你可能不需要非得记忆使用 chief notify，就是我们',
    '  programmatically 的实现的，就是你不会丢失往kylon里发消息，应该是这样的。',
    '',
    '○ Thought for 44.2s',
    '● Ran 2 commands',
    '  PR #1775 已压缩合并进 main（03ee1a3aeb）。',
    '────────────────────────────────────',
    '? for shortcuts',
  ].join('\n');

  const latest = extractLatestTurnReply(screen, '');
  assert.doesNotMatch(latest, /programmatically/);
  assert.equal(latest, 'PR #1775 已压缩合并进 main（03ee1a3aeb）。');

  const card = compileKylonCard({
    question: 'DS-118（Library 移进 + 独立底段）看图怎么样？下一步怎么走？',
    options: ['直接过门落 main', '落 main 并打 TestFlight'],
  });
  assert.equal(card.blocks[0].content, '请确认：DS-118（Library 移进 + 独立底段）看图怎么样？下一步怎么走？');
});

test('rich async delivery: manifest nonce verification, ACP thread upload + card publish, replay dedupe, and watchd rich routing with plain fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-rich-async-'));
  try {
    const storeDir = join(dir, 'manifests');
    const store = createAsyncDeliveryStore(storeDir);

    // 1. Stage manifest with 2 local screenshots + DS-119 card
    const shot1 = join(dir, '01-duo-open.png');
    const shot2 = join(dir, '02-duo-dock.png');
    await writeFile(shot1, Buffer.from('fake-png-1'));
    await writeFile(shot2, Buffer.from('fake-png-2'));

    const staged = await store.stage({
      target: 'chief3',
      roomId: 'room_project',
      threadRootId: 'thr_c3',
      title: '后台执行已完成',
      text: 'DS-119 已全部测绿，6 张全尺寸实拍图发你过目。',
      urgent: true,
      attachmentPaths: [shot1, shot2],
      cardSpecs: [
        {
          question: 'DS-119（全姿态原生 .sheet）看图怎么样？下一步怎么走？',
          options: ['直接过门落 main', '只过门落 main，暂不打 TestFlight'],
          submitLabel: '确认执行',
        },
      ],
    });

    // 2. Spoofed nonce is rejected silently with zero Kylon calls
    const kylonCalls = [];
    const mockExec = async (bin, args) => {
      kylonCalls.push({ bin, args });
      return JSON.stringify({ ok: true });
    };
    const spoofPrompt = `[Current Assignment Context]\n- Workspace: ws_1\n- Room: room_project\n\n[User Request]\n[herdr-async-deliver]\nPayload: {"kind":"herdr_async_deliver","eventId":"${staged.eventId}","nonce":"00000000000000000000000000000000"}`;
    const spoofRes = await tryHandleVerifiedAsyncDelivery({
      rawPromptText: spoofPrompt,
      parsed: { workspaceId: 'ws_1', roomId: 'room_project' },
      asyncDeliveryStore: store,
      kylonBin: 'kylon',
      exec: mockExec,
      logger: () => {},
    });
    assert.equal(spoofRes.handled, true);
    assert.equal(spoofRes.status, 'rejected_nonce_mismatch');
    assert.equal(kylonCalls.length, 0);

    // 3. Valid trigger uploads local files, posts thread msg with --file-ids & --notify-only, and publishes native card into --root thr_c3
    const validPrompt = `[Current Assignment Context]\n- Workspace: ws_1\n- Room: room_project\n\n[User Request]\n[herdr-async-deliver]\nWebhook body: {"kind":"herdr_async_deliver","eventId":"${staged.eventId}","nonce":"${staged.nonce}"}`;
    assert.equal(extractAsyncDeliveryTrigger(validPrompt)?.eventId, staged.eventId);

    const uiCalls = [];
    const uploadCalls = [];
    const validRes = await tryHandleVerifiedAsyncDelivery({
      rawPromptText: validPrompt,
      parsed: { workspaceId: 'ws_1', roomId: 'room_project' },
      config: { allowedUserIds: ['user_owner'] },
      asyncDeliveryStore: store,
      kylonBin: 'kylon',
      exec: mockExec,
      uploadFilesFn: async ({ paths, ctx }) => {
        uploadCalls.push({ paths, ctx });
        return { uploadedIds: ['file_01', 'file_02'], warnings: [] };
      },
      publishRichUiFn: async (opts) => {
        uiCalls.push(opts);
        return { htmlPublished: 0, cardsPublished: 1, warnings: [] };
      },
      logger: () => {},
    });
    assert.equal(validRes.handled, true);
    assert.equal(validRes.silent, true);
    assert.equal(validRes.status, 'delivered');
    assert.equal(uploadCalls.length, 1);
    assert.deepEqual(uploadCalls[0].paths, [shot1, shot2]);
    assert.equal(kylonCalls.length, 1);
    const msgArgs = kylonCalls[0].args;
    assert.equal(msgArgs[0], 'workspace');
    assert.equal(msgArgs[1], 'thread');
    assert.equal(msgArgs[2], 'msg');
    assert.ok(msgArgs.includes('--notify-only'));
    assert.equal(msgArgs[msgArgs.indexOf('--root') + 1], 'thr_c3');
    assert.equal(msgArgs[msgArgs.indexOf('--file-ids') + 1], 'file_01,file_02');
    assert.equal(msgArgs[msgArgs.indexOf('--mentions') + 1], 'user_owner');
    assert.equal(uiCalls.length, 1);
    assert.equal(uiCalls[0].passRootFlag, true);
    assert.equal(uiCalls[0].ctx.threadRootId, 'thr_c3');
    assert.equal(uiCalls[0].cardSpecs.length, 1);

    // 4. Duplicate replay is suppressed idempotently
    const dupRes = await tryHandleVerifiedAsyncDelivery({
      rawPromptText: validPrompt,
      parsed: { workspaceId: 'ws_1', roomId: 'room_project' },
      asyncDeliveryStore: store,
      kylonBin: 'kylon',
      exec: mockExec,
      logger: () => {},
    });
    assert.equal(dupRes.handled, true);
    assert.equal(dupRes.status, 'duplicate');
    assert.equal(kylonCalls.length, 1);

    // 5. herdr-watchd routes rich wakeups through richDeliverer (no `!last` hint!) and falls back to plain notifyRunner if rich fails
    const wmStore = createWatermarkStore(join(dir, 'wm'));
    const asyncStabilityMap = new Map();
    const webhooksFile = join(dir, 'webhooks.json');
    await writeFile(
      webhooksFile,
      JSON.stringify({
        'project-coding': { roomId: 'room_project', url: 'https://example.test/plain', richUrl: 'https://example.test/rich' },
      }),
      'utf8'
    );
    const routesFile = join(dir, 'routes.json');
    const config = {
      hcBin: 'mock-hc',
      readHistoryLines: 200,
      projects: [{ roomId: 'room_project', roomName: 'project-coding', repoPath: '/tmp/demo-repo' }],
      routes: [{ id: 'r3', match: { roomId: 'room_project', threadRootId: 'thr_c3' }, target: 'chief3' }],
    };
    await writeFile(routesFile, JSON.stringify(config), 'utf8');

    let turn = 30;
    let statusMs = 1_810_000_000_000;
    let screenText = '> 启动\n  已开工。';
    const mockHcFactory = () => ({
      async get() {
        return { state: 'live', turn, status_ms: statusMs, status: { state: 'done', msg: '' } };
      },
      async read() {
        return { text: screenText };
      },
    });

    await scanBoundSessionsForAsyncWakeups({
      config,
      watermarkStore: wmStore,
      asyncStabilityMap,
      hcClientFactory: mockHcFactory,
      notifyRunner: async () => ({ ok: true }),
      logger: () => {},
      nowMs: statusMs,
    });

    // Turn 31: rich wakeup -> goes to richUrl via triggerRichAsyncDelivery!
    turn = 31;
    statusMs += 60_000;
    screenText = [
      '> 启动',
      '  已开工。',
      '○ Thought for 10s',
      '  DS-119 全部跑绿，6 张图附上。',
      `  KYLON_ATTACH: ${shot1}`,
      '  KYLON_CARD_BEGIN',
      '  {"question":"DS-119 看图怎么样？","options":["过门落 main","再改改"]}',
      '  KYLON_CARD_END',
    ].join('\n');

    const plainCalls = [];
    const richWebhookPosts = [];
    const rRich = await scanBoundSessionsForAsyncWakeups({
      config,
      watermarkStore: wmStore,
      asyncStabilityMap,
      hcClientFactory: mockHcFactory,
      notifyRunner: async (args) => {
        plainCalls.push(args);
        return { ok: true };
      },
      richDeliverer: (opts) =>
        triggerRichAsyncDelivery({
          ...opts,
          webhooksPath: webhooksFile,
          routesPath: routesFile,
          asyncDeliveryStore: store,
          fetchImpl: async (url, init) => {
            richWebhookPosts.push({ url, body: JSON.parse(init.body) });
            return { ok: true, status: 200, text: async () => '{"accepted":true}' };
          },
          logger: () => {},
        }),
      logger: () => {},
      nowMs: statusMs + 1000,
    });
    assert.equal(rRich[0].action, 'async_delivered');
    assert.equal(rRich[0].mode, 'rich');
    assert.equal(plainCalls.length, 0);
    assert.equal(richWebhookPosts.length, 1);
    assert.equal(richWebhookPosts[0].url, 'https://example.test/rich');
    assert.equal(richWebhookPosts[0].body.kind, 'herdr_async_deliver');
    assert.ok(richWebhookPosts[0].body.eventId);
    assert.ok(richWebhookPosts[0].body.nonce);

    // Turn 32: if richUrl returns 500, gracefully falls back to plain notifyRunner (with `!last` hint)
    turn = 32;
    statusMs += 60_000;
    screenText = [
      '> 下一轮',
      '○ Thought for 5s',
      '  DS-120 已完成。',
      `  KYLON_ATTACH: ${shot2}`,
    ].join('\n');
    const rFallback = await scanBoundSessionsForAsyncWakeups({
      config,
      watermarkStore: wmStore,
      asyncStabilityMap,
      hcClientFactory: mockHcFactory,
      notifyRunner: async (args) => {
        plainCalls.push(args);
        return { ok: true };
      },
      richDeliverer: async () => ({ delivered: false, reason: 'http_500' }),
      logger: () => {},
      nowMs: statusMs + 1000,
    });
    assert.equal(rFallback[0].mode, 'plain');
    assert.equal(plainCalls.length, 1);
    assert.match(plainCalls[0][1], /!last/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Claude Code: stripTrailingChrome removes ghost recommendation input box and readClaudeTurnReply reads full untruncated JSONL reply', async () => {
  const claudeScreen = [
    '  生产已经从 rc274 走到 rc286。',
    '  1. 首页改版，有两个 PR 撞在一起。',
    '✻ Baked for 1m 31s · done 4:55 PM',
    '                                                ✔ Update installed · /restart to apply',
    '──────────────────────────────────────────────────────────── chief2 ─',
    '❯\u00a0看一下 #1780 的实际效果，截图给我',
    '─────────────────────────────────────────────────────────────────────',
    '',
    '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    '[hc] incomplete: older output may be missing',
  ].join('\n');

  const stripped = stripTrailingChrome(claudeScreen);
  assert.equal(stripped.length, 2);
  assert.doesNotMatch(stripped.join('\n'), /看一下 #1780/);
  assert.doesNotMatch(stripped.join('\n'), /chief2/);

  // Test JSONL transcript reader against realistic Claude Code records
  const dir = await mkdtemp(join(tmpdir(), 'herdr-claude-jsonl-'));
  try {
    const uuid = 'aaaaaaaa-1111-4222-8333-444444444444';
    const cwd = '/tmp/demo-repo';
    const projDir = join(dir, encodeClaudeProjectDir(cwd));
    const { mkdir } = await import('node:fs/promises');
    await mkdir(projDir, { recursive: true });

    const jsonl = [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-05T22:54:08.066Z',
        message: { role: 'user', content: '看一下Alex 的进度。看一下需要我做决策的PR.' },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-05T22:55:10.000Z',
        message: { id: 'msg_tool', role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }] },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-05T22:55:13.407Z',
        message: { role: 'user', content: [{ type: 'tool_result', content: 'PR list output' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-05T22:55:34.808Z',
        message: { id: 'msg_final', role: 'assistant', content: [{ type: 'thinking', thinking: 'internal thought' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-05T22:55:39.069Z',
        message: {
          id: 'msg_final',
          role: 'assistant',
          content: [{ type: 'text', text: '## Alex 的进度\n\n从 12-01 到现在他合了 151 个 PR。\n\n需要你决定的有 #1779/#1780、#1781 和 #1765。' }],
        },
      }),
    ].join('\n');

    await writeFile(join(projDir, `${uuid}.jsonl`), jsonl + '\n', 'utf8');

    const info = {
      name: 'chief2',
      cwd,
      argv: ['claude', '--resume', uuid],
      status: { app: 'claude-code', state: 'done' },
    };

    const replyWithSent = await readClaudeTurnReply(info, {
      sentText: '看一下Alex 的进度。看一下需要我做决策的PR.',
      projectsRoot: dir,
    });
    assert.match(replyWithSent, /## Alex 的进度/);
    assert.match(replyWithSent, /151 个 PR/);
    assert.doesNotMatch(replyWithSent, /internal thought/);

    const replyLast = await readClaudeTurnReply(info, { projectsRoot: dir });
    assert.equal(replyLast, replyWithSent);

    // Regression: multi-MB base64 screenshot tool_result pushes `user` record beyond 512 KiB tail window
    const hugeBase64 = 'A'.repeat(2_600_000);
    const imageHeavyJsonl = [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-05T23:06:24.000Z',
        message: { role: 'user', content: '什么是juice 设计? 截图样子给我看。' },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-05T23:07:10.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', data: hugeBase64 } }] }],
        },
      }),
      JSON.stringify({
        type: 'last-prompt',
        lastPrompt: '什么是juice 设计? 截图样子给我看。',
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-05T23:07:40.000Z',
        message: {
          id: 'msg_img_heavy',
          role: 'assistant',
          content: [{ type: 'text', text: '合进去的那一版首页已经上线了，Juice 是一个 AI 设计工具。' }],
        },
      }),
    ].join('\n');
    const uuid2 = 'bbbbbbbb-27fe-40a4-8003-0d1b27dd5f28';
    await writeFile(join(projDir, `${uuid2}.jsonl`), imageHeavyJsonl + '\n', 'utf8');
    const info2 = { ...info, argv: ['claude', '--resume', uuid2] };
    const heavyReply = await readClaudeTurnReply(info2, {
      sentText: '什么是juice 设计? 截图样子给我看。',
      minTimestampMs: Date.parse('2026-12-05T23:06:20.000Z'),
      projectsRoot: dir,
    });
    assert.match(heavyReply, /Juice 是一个 AI 设计工具/);
    const heavyLast = await readClaudeTurnReply(info2, { projectsRoot: dir });
    assert.equal(heavyLast, heavyReply);

    // Regression: Claude Code `queued_command` attachment when user sends mid-turn
    const queuedJsonl = [
      JSON.stringify({
        type: 'attachment',
        timestamp: '2026-12-06T00:50:13.537Z',
        attachment: {
          type: 'queued_command',
          prompt: '对，路线图上你就不能改一下吗？断网了还是登录状态对不对？',
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-06T00:54:18.883Z',
        message: {
          id: 'msg_queued_final',
          role: 'assistant',
          content: [{ type: 'text', text: '先答你新问的，再答第 7 条。登录和在线我们是对齐的。' }],
        },
      }),
    ].join('\n');
    const uuid3 = 'cccccccc-27fe-40a4-8003-0d1b27dd5f28';
    await writeFile(join(projDir, `${uuid3}.jsonl`), queuedJsonl + '\n', 'utf8');
    const info3 = { ...info, argv: ['claude', '--resume', uuid3] };
    const queuedReply = await readClaudeTurnReply(info3, {
      sentText: '对，路线图上你就不能改一下吗？断网了还是登录状态对不对？',
      projectsRoot: dir,
    });
    assert.match(queuedReply, /登录和在线我们是对齐的/);

    // Regression: when a Claude Code session is copied across accounts or forked in-place,
    // `~/.claude/sessions/<pid>.json` holds the live sessionId while launch `argv --resume`
    // still points to the old frozen transcript (e.g. ending in a weekly limit error).
    const sessionsDir = join(dir, '_sessions');
    await mkdir(sessionsDir, { recursive: true });
    const staleOldUuid = 'dddddddd-1111-4222-8333-444444444444';
    const liveCopiedUuid = 'eeeeeeee-1111-4222-8333-444444444444';
    await writeFile(
      join(projDir, `${staleOldUuid}.jsonl`),
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: '整理一下进度' } }),
        JSON.stringify({
          type: 'assistant',
          isApiErrorMessage: true,
          message: { id: 'msg_old_limit', role: 'assistant', content: [{ type: 'text', text: "You've hit your weekly limit" }] },
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    await writeFile(
      join(projDir, `${liveCopiedUuid}.jsonl`),
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: '整理一下进度' } }),
        JSON.stringify({
          type: 'assistant',
          message: { id: 'msg_live_ok', role: 'assistant', content: [{ type: 'text', text: '剩下 6 件，推荐先做照片缩图。' }] },
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    await writeFile(
      join(sessionsDir, '99123.json'),
      JSON.stringify({ pid: 99123, sessionId: liveCopiedUuid, cwd }),
      'utf8'
    );
    const copiedInfo = {
      ...info,
      pid: 99123,
      argv: ['claude', '--resume', staleOldUuid],
      foreground: { pid: 99123, argv: ['claude', '--resume', staleOldUuid], cwd },
    };
    const copiedReply = await readClaudeTurnReply(copiedInfo, {
      projectsRoot: dir,
      sessionsRoot: sessionsDir,
    });
    assert.equal(copiedReply, '剩下 6 件，推荐先做照片缩图。');

    // Regression: Claude Code OSC 7501 status.msg while working must NEVER trigger earlySettled
    assert.equal(hasActiveForegroundSpinner('✻ Brewing…\nesc to interrupt'), true);
    let ccWaitCalls = 0;
    const ccHc = {
      async get() {
        return {
          state: 'live',
          turn: ccWaitCalls >= 4 ? 14 : 13,
          status: {
            app: 'claude-code',
            state: ccWaitCalls >= 4 ? 'done' : 'working',
            msg: ccWaitCalls >= 4 ? '' : 'Close the finished connector advisor session',
          },
        };
      },
      async read() {
        if (ccWaitCalls >= 4) {
          return { text: '❯ 测试\n\n  真正的完整回复。\n\n────────────────────────────────── chief2 ─\n❯\n──────────────────────────────────────────\n  ⏵⏵ bypass permissions on' };
        }
        return { text: '❯ 测试\n  ✻ Brewing…\n  esc to interrupt' };
      },
      async send() {
        ccWaitCalls++;
        return { wait: { ended: false, reason: 'timeout' } };
      },
      async wait() {
        ccWaitCalls++;
        return ccWaitCalls >= 4 ? { wait: { ended: true } } : { wait: { ended: false, reason: 'timeout' } };
      },
    };
    const ccStateStore = createTurnStateStore(join(dir, 'cc-state'));
    const ccRes = await forwardToChief({
      userText: '测试',
      parsed: { workspaceId: 'ws', roomId: 'rm' },
      route: { target: 'chief2', mode: 'reply' },
      config: { waitChunkSeconds: 5, earlyReplyCheckSeconds: 1, maxWaitRounds: 6, readHistoryLines: 50 },
      hc: ccHc,
      stateStore: ccStateStore,
      watchStore: createWatchStore(join(dir, 'cc-watch')),
      watermarkStore: createWatermarkStore(join(dir, 'cc-wm')),
    });
    assert.doesNotMatch(ccRes.text, /Close the finished connector/);
    assert.match(ccRes.text, /真正的完整回复/);

    // Ensure parseClaudeTranscriptTail handles missing user turn cleanly
    assert.equal(parseClaudeTranscriptTail('', {}).foundUserTurn, false);

    // Cross-agent isForegroundPromptIdle checks (Antigravity, Claude Code, generic TUI)
    assert.equal(isForegroundPromptIdle('────────────\n>\n────────────\n? for shortcuts   auto · 1 task(s)'), true);
    assert.equal(isForegroundPromptIdle('────────────\n>\n────────────\nesc to cancel   auto'), false);
    assert.equal(
      isForegroundPromptIdle('✻ Brewed for 14s · done 9:13 PM\n──────────── chief2 ─\n❯\n────────────\n  ⏵⏵ bypass permissions on · 3 background tasks · ↓ to manage'),
      true
    );
    assert.equal(
      isForegroundPromptIdle('✽ Synthesizing…\n──────────── chief2 ─\n❯\n────────────\n  ⏵⏵ bypass permissions on · 2 background tasks · esc to interrupt'),
      false
    );
    assert.equal(isForegroundPromptIdle('────────────\n›\n────────────'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('blocked permission dialog: forwardToChief shows 1-tap approval card instead of throwing, card click sends hc keys, and watchd alerts once proactively', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-blocked-'));
  try {
    let sendCalled = false;
    const keysSent = [];
    let state = 'blocked';
    const mockHc = {
      async get() {
        return {
          state: 'live',
          turn: 48,
          status_ms: 1796552317941,
          status: { app: 'claude-code', state, kind: 'permission', msg: 'approve Bash: rm -rf $S/$d' },
        };
      },
      async read() {
        return { text: 'Dangerous rm operation\nDo you want to proceed?\n❯ 1. Yes\n  2. No' };
      },
      async send() {
        sendCalled = true;
        throw new Error('should not call send while blocked');
      },
      async keys(_target, k) {
        keysSent.push(k);
        state = 'working';
      },
    };

    // 1. Incoming human message while blocked returns clean dialog + 1-tap card without calling hc.send
    const res = await forwardToChief({
      userText: '帮我继续排查',
      parsed: { workspaceId: 'ws', roomId: 'rm', threadRootId: 'thr' },
      route: { target: 'chief2', mode: 'reply' },
      config: { readHistoryLines: 50 },
      hc: mockHc,
      stateStore: createTurnStateStore(join(dir, 'state')),
      watchStore: createWatchStore(join(dir, 'watch')),
      watermarkStore: createWatermarkStore(join(dir, 'wm')),
    });
    assert.equal(sendCalled, false);
    assert.match(res.text, /终端确认弹窗/);
    assert.match(res.text, /rm -rf \$S\/\$d/);
    assert.equal(res.extraCards?.length, 1);
    assert.equal(res.extraCards[0].actions.length, 3);

    // 2. watchd proactively notifies ONCE per blocked status_ms via richDeliverer
    const wmStore = createWatermarkStore(join(dir, 'wm2'));
    await wmStore.markDelivered('chief2', { turn: 48, statusMs: 1796552000000, deliveredReply: 'old' });
    const richDelivered = [];
    const cfg = {
      hcBin: 'mock-hc',
      projects: [{ roomId: 'rm', roomName: 'project-coding', repoPath: '/tmp/demo-repo' }],
      routes: [{ id: 'r2', match: { roomId: 'rm', threadRootId: 'thr' }, target: 'chief2' }],
    };
    const r1 = await scanBoundSessionsForAsyncWakeups({
      config: cfg,
      watermarkStore: wmStore,
      asyncStabilityMap: new Map(),
      hcClientFactory: () => mockHc,
      notifyRunner: async () => ({ ok: true }),
      richDeliverer: async (opts) => {
        richDelivered.push(opts);
        return { delivered: true, eventId: 'ev_blk_1' };
      },
      logger: () => {},
    });
    assert.equal(r1[0].action, 'blocked_notified');
    assert.equal(richDelivered.length, 1);
    assert.equal(richDelivered[0].cardSpecs.length, 1);

    // Second tick on same blocked status_ms does NOT spam
    const r2 = await scanBoundSessionsForAsyncWakeups({
      config: cfg,
      watermarkStore: wmStore,
      asyncStabilityMap: new Map(),
      hcClientFactory: () => mockHc,
      notifyRunner: async () => ({ ok: true }),
      richDeliverer: async (opts) => {
        richDelivered.push(opts);
        return { delivered: true, eventId: 'ev_blk_2' };
      },
      logger: () => {},
    });
    assert.equal(r2.length, 0);
    assert.equal(richDelivered.length, 1);

    // 3. Tapping "拒绝该操作（选 No）" sends `down enter`
    const payload = buildBlockedDialogPayload({ target: 'chief2', info: await mockHc.get() });
    const denyReply = await handleBlockedCardInteraction(
      `UI card summary: ${payload.cardSpec.fallbackText}\nInteraction: Owner clicked "拒绝该操作（选 No）"`,
      { route: { target: 'chief2' }, hc: mockHc }
    );
    assert.match(denyReply, /弹窗已解除/);
    assert.deepEqual(keysSent[0], ['down', 'enter']);

    // Once unblocked, duplicate click is harmless
    const dupReply = await handleBlockedCardInteraction(
      `UI card summary: ${payload.cardSpec.fallbackText}\nInteraction: Owner clicked "允许执行（发送 Yes）"`,
      { route: { target: 'chief2' }, hc: mockHc }
    );
    assert.match(dupReply, /已不在弹窗等待状态/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('hasTransientCliSurvey detects Antigravity feedback survey and forwardToChief dismisses it before hc.send', async () => {
  const surveyScreen = [
    'Some previous output',
    '',
    " How's the CLI experience so far? Help us improve:",
    ' [1] Good  [2] Fine  [3] Bad  [0] Skip',
    '',
    '? for shortcuts                       auto · Gemini 4 Neon · xhigh · 2 task(s) · /tasks',
  ].join('\n');
  assert.equal(hasTransientCliSurvey(surveyScreen), true);
  assert.equal(hasTransientCliSurvey('Allow Bash(git push)?\n> 1. Yes\n  2. No'), false);

  const dir = await mkdtemp(join(tmpdir(), 'herdr-survey-dismiss-'));
  try {
    const events = [];
    let surveyCleared = false;
    let promptSent = false;
    const mockHc = {
      async get() {
        return { address: 't100', name: 'chief-agy', state: 'live', turn: 10, status: { app: 'antigravity', state: 'idle' } };
      },
      async read() {
        if (!surveyCleared) return { text: surveyScreen };
        if (!promptSent) return { text: 'Some previous output\n> ' };
        return { text: 'Some previous output\n> Proceed with option A\n\nConfirmed and continuing now.\n> ' };
      },
      async keys(_target, keyList) {
        events.push({ op: 'keys', keyList });
        if (keyList[0] === '0') surveyCleared = true;
      },
      async send(_target, text) {
        promptSent = true;
        events.push({ op: 'send', text, surveyCleared });
        return { started: true, wait: { reason: 'status', status: 'done' } };
      },
    };
    const res = await forwardToChief({
      userText: 'Proceed with option A',
      parsed: { roomId: 'r1', threadRootId: 'th1', triggerMessageId: 'm1' },
      route: { target: 'chief-agy', mode: 'turn' },
      config: { hcBin: 'mock-hc', readHistoryLines: 100, waitChunkSeconds: 30, maxWaitRounds: 1 },
      hc: mockHc,
      stateStore: createTurnStateStore(join(dir, 'state')),
      watchStore: createWatchStore(join(dir, 'watch')),
      watermarkStore: createWatermarkStore(join(dir, 'wm')),
    });
    assert.equal(events[0].op, 'keys');
    assert.deepEqual(events[0].keyList, ['0']);
    assert.equal(events[1].op, 'send');
    assert.equal(events[1].surveyCleared, true);
    assert.match(res.text, /Confirmed and continuing now/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('processWatchTicket delivers settled native progress while working even when sentText never landed in transcript', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-watchd-swallowed-'));
  try {
    const transcriptPath = join(dir, 'transcript_full.jsonl');
    const oldDelivered = 'First spec update already delivered to Kylon.';
    const newProgress = 'All 3 foundation tasks passed review and PR #2416 is open.';

    // Case 1: Only the already-delivered reply exists in transcript -> must NOT re-deliver
    const initialLines = [
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        created_at: '2026-12-17T07:35:00Z',
        content: '<USER_REQUEST>\nEarlier task\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-17T07:45:00Z',
        content: oldDelivered,
      }),
    ];
    await writeFile(transcriptPath, initialLines.join('\n') + '\n', 'utf8');

    const watchStore = createWatchStore(join(dir, 'watches'));
    const watermarkStore = createWatermarkStore(join(dir, 'watermarks'));
    await watermarkStore.markDelivered('usecase-cheif', {
      turn: 26,
      statusMs: 1797492667924,
      deliveredReply: oldDelivered,
      transcriptPath,
      transcriptCreatedMs: 1797247008260,
    });
    const ticket = {
      hcBin: 'mock-hc',
      target: 'usecase-cheif',
      roomId: 'room1',
      threadRootId: 'thr1',
      beforeText: oldDelivered,
      sentText: 'Swallowed follow-up message never recorded as USER_INPUT',
      lastDeliveredText: '',
      expectedTurn: 26,
      readHistoryLines: 200,
      reason: 'timeout',
      createdAt: new Date().toISOString(),
    };
    await watchStore.write('usecase-cheif', ticket);

    const delivered = [];
    const mockHc = {
      async get() {
        return {
          address: 't100',
          name: 'usecase-cheif',
          state: 'live',
          turn: 26,
          created_ms: 1797247008260,
          status: { app: 'antigravity', state: 'working' },
          status_ms: 1797492667924,
          cwd: '/Volumes/Dev/code/Eva',
        };
      },
      async read() {
        return { text: `${oldDelivered}\n\n${newProgress}\n> \n? for shortcuts` };
      },
    };
    const stabilityMap = new Map();

    // Tick with ONLY oldDelivered in transcript: no duplicate delivery!
    for (let i = 0; i < 4; i++) {
      await processWatchTicket(ticket, {
        watchStore,
        watermarkStore,
        stabilityMap,
        hcClientFactory: () => mockHc,
        notifyRunner: async (args) => {
          delivered.push(args);
        },
        richDeliverer: null,
        logger: () => {},
      });
    }
    assert.equal(delivered.length, 0);

    // Case 2: Append genuinely new settled progress -> delivered cleanly after 3 stable ticks!
    await writeFile(
      transcriptPath,
      [
        ...initialLines,
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-17T08:02:20Z',
          content: newProgress,
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    for (let i = 0; i < 3; i++) {
      const freshTicket = await watchStore.read('usecase-cheif');
      await processWatchTicket(freshTicket, {
        watchStore,
        watermarkStore,
        stabilityMap,
        hcClientFactory: () => mockHc,
        notifyRunner: async (args) => {
          delivered.push(args);
        },
        richDeliverer: null,
        logger: () => {},
      });
    }
    assert.equal(delivered.length, 1);
    assert.match(delivered[0][1], /PR #2416/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('child blocked-dialog bubbling: watchd bubbles child & grandchild blocked dialogs to parent Chief thread, dedupes, flips No-first trust keys, and blocks spoofed targets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-child-blocked-'));
  try {
    const trustScreen = [
      'Accessing workspace: /tmp/new-project',
      'Quick safety check: Is this a project you created or one you trust?',
      ' ❯ No, exit',
      '   Yes, I trust this folder',
      'enter to confirm · esc to cancel',
    ].join('\n');

    const keysLog = [];
    let t118Blocked = true;
    const terminals = [
      { address: 't112', name: 'moment-chief', parent: null, state: 'live', status: 'working', cwd: '/tmp/new-project' },
      { address: 't118', name: 'gemini-review', parent: 't112', state: 'live', status: 'blocked', cwd: '/tmp/new-project' },
      { address: 't119', name: 'deep-helper', parent: 't118', state: 'live', status: 'blocked', cwd: '/tmp/new-project' },
      { address: 't120', name: 'mounted-child', parent: 't112', state: 'live', status: 'blocked', cwd: '/tmp/new-project' },
      { address: 't999', name: 'other-chief-child', parent: 't500', state: 'live', status: 'blocked', cwd: '/tmp/other' },
      { address: 't500', name: 'other-chief', parent: null, state: 'live', status: 'idle', cwd: '/tmp/other' },
    ];

    const mockHc = {
      async list() {
        return terminals.map((t) => (t.address === 't118' ? { ...t, status: t118Blocked ? 'blocked' : 'working' } : t));
      },
      async get(target) {
        const found = terminals.find((t) => t.address === target || t.name === target);
        if (!found) throw new Error(`not found: ${target}`);
        const st = found.address === 't118' ? (t118Blocked ? 'blocked' : 'working') : found.status;
        return {
          address: found.address,
          name: found.name,
          parent: found.parent,
          state: found.state,
          status: { app: 'claude-code', state: st, kind: st === 'blocked' ? 'permission' : undefined },
          status_ms: found.address === 't118' ? 1797500001000 : 1797500002000,
          cwd: found.cwd,
        };
      },
      async read(target) {
        if (target === 't118') return { text: trustScreen };
        return { text: 'Allow Bash(npm test)?\n❯ Yes\n  No' };
      },
      async keys(target, keys) {
        keysLog.push({ target, keys });
        if (target === 't118') t118Blocked = false;
      },
    };

    const wmStore = createWatermarkStore(join(dir, 'wm'));
    const cfg = {
      hcBin: 'mock-hc',
      routes: [
        { id: 'r-parent', match: { roomId: 'rm1', threadRootId: 'thr-parent' }, target: 'moment-chief' },
        { id: 'r-mounted', match: { roomId: 'rm1', threadRootId: 'thr-mounted' }, target: 'mounted-child' },
      ],
    };

    const richDelivered = [];
    // Within 20s debounce window (5s after status_ms): transient trust popup is held back so parent Chief can auto-clear it
    const resEarly = await scanChildBlockedDialogs({
      config: cfg,
      watermarkStore: wmStore,
      hcClientFactory: () => mockHc,
      notifyRunner: async () => ({ ok: true }),
      richDeliverer: async (opts) => {
        richDelivered.push(opts);
        return { delivered: true, eventId: `ev_early_${richDelivered.length}` };
      },
      nowMs: 1797500006000,
      debounceMs: 20000,
      logger: () => {},
    });
    assert.equal(resEarly.length, 0);
    assert.equal(richDelivered.length, 0);

    // After >= 20s still blocked: bubble to parent Chief's Kylon thread!
    const res1 = await scanChildBlockedDialogs({
      config: cfg,
      watermarkStore: wmStore,
      hcClientFactory: () => mockHc,
      notifyRunner: async () => ({ ok: true }),
      richDeliverer: async (opts) => {
        richDelivered.push(opts);
        return { delivered: true, eventId: `ev_${richDelivered.length}` };
      },
      nowMs: 1797500030000,
      debounceMs: 20000,
      logger: () => {},
    });

    // t118 (direct child) and t119 (grandchild) bubbled to moment-chief;
    // t120 skipped (has its own dedicated route), t999 skipped (owned by unbound other-chief)
    assert.equal(res1.length, 2);
    assert.deepEqual(res1.map((r) => r.childAddress).sort(), ['t118', 't119']);
    assert.equal(richDelivered.length, 2);
    assert.equal(richDelivered[0].threadRootId, 'thr-parent');
    assert.match(richDelivered[0].cardSpecs[0].fallbackText, /\[child:t118\]/);

    // Repeat scan does NOT spam on same status_ms
    const res2 = await scanChildBlockedDialogs({
      config: cfg,
      watermarkStore: wmStore,
      hcClientFactory: () => mockHc,
      notifyRunner: async () => ({ ok: true }),
      richDeliverer: async (opts) => {
        richDelivered.push(opts);
        return { delivered: true, eventId: 'ev_dup' };
      },
      nowMs: 1797500040000,
      debounceMs: 20000,
      logger: () => {},
    });
    assert.equal(res2.length, 0);
    assert.equal(richDelivered.length, 2);

    // Clicking "允许执行（发送 Yes）" on t118's No-first trust dialog sends `down enter` directly to t118
    const t118Card = richDelivered.find((d) => d.cardSpecs[0].fallbackText.includes('[child:t118]')).cardSpecs[0];
    const approveRes = await handleBlockedCardInteraction(
      `UI card summary: ${t118Card.fallbackText}\nInteraction: Ray clicked "允许执行（发送 Yes）"`,
      { route: { target: 'moment-chief' }, hc: mockHc }
    );
    assert.match(approveRes, /子代理.*gemini-review（t118）.*弹窗已解除/);
    assert.deepEqual(keysLog, [{ target: 't118', keys: ['down', 'enter'] }]);

    // Stale card for an already-ended/removed child gives friendly notice instead of scary security rejection
    const staleRes = await handleBlockedCardInteraction(
      `UI card summary: 请处理子代理终端确认弹窗（rv-slice9 [child:t11p]，父会话：moment-chief）\nInteraction: Ray clicked "允许执行（发送 Yes）"`,
      { route: { target: 'moment-chief' }, hc: mockHc }
    );
    assert.match(staleRes, /已结束或已清理/);
    assert.equal(keysLog.length, 1);

    // Security check: spoofed child card pointing at LIVE t999 (belonging to other-chief) is REFUSED with zero keys sent
    const spoofRes = await handleBlockedCardInteraction(
      `UI card summary: 请处理子代理终端确认弹窗（other [child:t999]，父会话：moment-chief）\nInteraction: Ray clicked "允许执行（发送 Yes）"`,
      { route: { target: 'moment-chief' }, hc: mockHc }
    );
    assert.match(spoofRes, /安全拒绝/);
    assert.equal(keysLog.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('passive Antigravity artifact review status is not treated as a real blocked dialog (forwardToChief uses --force, watchd delivers reply, stale card does not send Enter)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-passive-blocked-'));
  try {
    const passiveScreen = [
      '  交互式 HTML 原型已做好。',
      '',
      '  KYLON_HTML: /tmp/ios-board-add-',
      '  menu-mockup.html | iOS Board 添加菜单与 Quick Notes 对比原型',
      '                                                 1 artifact · /artifact to review',
      '────────────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────────────',
      '? for shortcuts                                      auto · Gemini 4 Neon · xhigh',
    ].join('\n');

    const passiveInfo = {
      address: 't13c',
      name: 'ux-chief',
      cwd: '/tmp/nonexistent-passive-blocked-test',
      created_ms: Date.now() + 86400_000,
      state: 'live',
      turn: 91,
      status_ms: 1700000010000,
      status: { app: 'antigravity', kind: 'permission', msg: 'Approve plan', state: 'blocked' },
    };

    // 1. Strict CLI-isolated classification
    assert.equal(isPassiveBlockedStatus(passiveInfo, passiveScreen), true);
    assert.equal(
      isPassiveBlockedStatus(
        { ...passiveInfo, status: { app: 'claude-code', kind: 'permission', msg: 'Approve plan', state: 'blocked' } },
        passiveScreen
      ),
      false
    );
    assert.equal(
      isPassiveBlockedStatus(
        passiveInfo,
        'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEnter to confirm · Esc to cancel'
      ),
      false
    );

    // 2. Stale blocked card click on passive status does NOT blindly send Enter
    const keysSent = [];
    const staleReply = await handleBlockedCardInteraction(
      'UI card summary: 请处理终端确认弹窗（ux-chief）\nInteraction: Ray clicked "允许执行（发送 Yes）"',
      {
        route: { target: 'ux-chief' },
        hc: {
          async get() { return passiveInfo; },
          async read() { return { text: passiveScreen }; },
          async keys(_t, k) { keysSent.push(k); },
        },
      }
    );
    assert.equal(keysSent.length, 0);
    assert.match(staleReply, /并没有真正的终端确认弹窗/);

    // 3. forwardToChief passes `force: true` and delivers reply even when the new turn also ends in passive blocked
    const sendCalls = [];
    let currentTurn = 91;
    let currentStatusMs = 1700000010000;
    let currentScreen = passiveScreen;
    const mockHc = {
      async get() {
        return {
          ...passiveInfo,
          turn: currentTurn,
          status_ms: currentStatusMs,
        };
      },
      async read() {
        return { text: currentScreen };
      },
      async send(_target, text, opts) {
        sendCalls.push({ text, opts });
        currentTurn = 92;
        currentStatusMs = 1700000020000;
        currentScreen = [
          '> 选方案 A 开工',
          '',
          '  收到，按方案 A 开始落地。',
          '                                                 1 artifact · /artifact to review',
          '────────────────────────────────────────────────────────────────────────────────',
          '>',
          '────────────────────────────────────────────────────────────────────────────────',
          '? for shortcuts                                      auto · Gemini 4 Neon · xhigh',
        ].join('\n');
        return { wait: { ended: true } };
      },
    };

    const fwdRes = await forwardToChief({
      userText: '选方案 A 开工',
      parsed: { workspaceId: 'ws', roomId: 'rm', threadRootId: 'thr' },
      route: { target: 'ux-chief', mode: 'reply' },
      config: { readHistoryLines: 50 },
      hc: mockHc,
      stateStore: createTurnStateStore(join(dir, 'state')),
      watchStore: createWatchStore(join(dir, 'watch')),
      watermarkStore: createWatermarkStore(join(dir, 'wm')),
    });
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].opts.force, true);
    assert.match(fwdRes.text, /收到，按方案 A 开始落地/);
    assert.equal(fwdRes.extraCards, undefined);

    // 4. watchd async wakeup delivers the finished turn (with KYLON_HTML) instead of a fake blocked card
    const wmStore = createWatermarkStore(join(dir, 'wm-async'));
    const fakeTranscript = join(dir, 'transcript_full.jsonl');
    await writeFile(
      fakeTranscript,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: '<USER_REQUEST>\n给我一个 artifact HTML 的 mockup\n</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: '交互式 HTML 原型已做好。\n\nKYLON_HTML: /tmp/ios-board-add-menu-mockup.html | iOS Board 添加菜单与 Quick Notes 对比原型',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    await wmStore.markDelivered('ux-chief', {
      turn: 90,
      statusMs: 1700000005000,
      deliveredReply: 'old turn 90',
      transcriptPath: fakeTranscript,
      transcriptCreatedMs: passiveInfo.created_ms,
    });
    const richDelivered = [];
    const watchHc = {
      async get() { return passiveInfo; },
      async read() {
        return {
          text: [
            '> 给我一个 artifact HTML 的 mockup',
            '',
            passiveScreen,
          ].join('\n'),
        };
      },
    };
    const cfg = {
      hcBin: 'mock-hc',
      projects: [{ roomId: 'rm', roomName: 'loaf-coding', repoPath: '/tmp/eva' }],
      routes: [{ id: 'r1', match: { roomId: 'rm', threadRootId: 'thr' }, target: 'ux-chief' }],
    };
    const asyncRes = await scanBoundSessionsForAsyncWakeups({
      config: cfg,
      watermarkStore: wmStore,
      asyncStabilityMap: new Map(),
      hcClientFactory: () => watchHc,
      notifyRunner: async () => ({ ok: true }),
      richDeliverer: async (opts) => {
        richDelivered.push(opts);
        return { delivered: true, eventId: 'ev_passive_html' };
      },
      logger: () => {},
    });
    assert.equal(asyncRes.length, 1);
    assert.equal(asyncRes[0].action, 'async_delivered');
    assert.equal(richDelivered.length, 1);
    assert.equal(richDelivered[0].cardSpecs.length, 0);
    assert.deepEqual(richDelivered[0].htmlItems, [
      { path: '/tmp/ios-board-add-menu-mockup.html', title: 'iOS Board 添加菜单与 Quick Notes 对比原型' },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractRichUiDirectives joins wrapped KYLON_HTML paths with trailing pipe title and ignores directives inside code fences', () => {
  const sample = [
    '当前弹窗画面：',
    '```',
    'KYLON_HTML: /tmp/inside-fence-',
    'ignored.html | 不应解析',
    'KYLON_ATTACH: /tmp/inside-fence.png',
    '```',
    '',
    '交互式原型已做好。',
    'KYLON_HTML: /Users/raymacmini/.gemini/antigravity-cli/brain/28587325-8dc2-44ec-9096-823f16b3c7d6/ios-board-add-',
    'menu-mockup.html | iOS Board 添加菜单与 Quick Notes 对比原型',
    'KYLON_ATTACH: /tmp/real-shot.png',
  ].join('\n');

  const attach = extractAttachmentDirectives(sample);
  assert.deepEqual(attach.paths, ['/tmp/real-shot.png']);
  assert.match(attach.cleanedText, /KYLON_ATTACH: \/tmp\/inside-fence\.png/);

  const rich = extractRichUiDirectives(attach.cleanedText);
  assert.deepEqual(rich.htmlItems, [
    {
      path: '/Users/raymacmini/.gemini/antigravity-cli/brain/28587325-8dc2-44ec-9096-823f16b3c7d6/ios-board-add-menu-mockup.html',
      title: 'iOS Board 添加菜单与 Quick Notes 对比原型',
    },
  ]);
  assert.match(rich.cleanedText, /KYLON_HTML: \/tmp\/inside-fence-/);
  assert.match(rich.cleanedText, /ignored\.html \| 不应解析/);
});

test('processWatchTicket delivers subsequent <hc from> KYLON_CARD turn and later timer turns while background_subagent ticket stays working', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-watchd-superseded-'));
  try {
    const transcriptPath = join(dir, 'transcript_full.jsonl');
    const sentPrompt = '稳妥一点，还是按原计划 23:01 准点推 rc320。 MacBook Pro 那边我已经跟他说了，已经清了。';
    const initialReply = '明白，保持原计划 `23:01`（UTC `05:01`）准点自动唤醒推 `rc320`，后续步骤一气呵成跑完后向你汇报。';
    const cardReply = [
      '发版前补一条刚核实出来的事实，Mac `rc109` 需要你知情后补确认一句我再切：',
      '',
      'KYLON_CARD_BEGIN',
      '{"question":"知悉 Mac rc109 为 Schema 11→12 单程升级后，怎么安排？","options":[{"label":"照原计划全推","description":"出问题往前热修 rc110"},{"label":"只推 Web rc320","description":"Mac 先按住"}],"submitLabel":"确认"}',
      'KYLON_CARD_END',
    ].join('\n');
    const timerReply = '已于 `23:01` 准点推送 `loafboard-web-v0.1.0-rc320`，正在后台盯守 CI 部署。';

    const baseLines = [
      JSON.stringify({
        step_index: 5982,
        type: 'USER_INPUT',
        created_at: '2026-12-25T04:26:39Z',
        content: `<USER_REQUEST>\n${sentPrompt}\n</USER_REQUEST>`,
      }),
      JSON.stringify({
        step_index: 5983,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-25T04:26:45Z',
        content: initialReply,
      }),
    ];
    await writeFile(transcriptPath, baseLines.join('\n') + '\n', 'utf8');

    const watchStore = createWatchStore(join(dir, 'watches'));
    const watermarkStore = createWatermarkStore(join(dir, 'watermarks'));
    await watermarkStore.markDelivered('backend-chief', {
      turn: 371,
      statusMs: 1798168979088,
      deliveredReply: initialReply,
      transcriptPath,
      transcriptCreatedMs: 1797649699633,
    });
    const sentAtMs = Date.parse('2026-12-25T04:26:38Z');
    await watchStore.write('backend-chief', {
      hcBin: 'mock-hc',
      target: 'backend-chief',
      roomId: 'room_loaf',
      threadRootId: 'thr_backend',
      beforeText: initialReply,
      sentText: sentPrompt,
      sentAtMs,
      lastDeliveredText: initialReply,
      expectedTurn: 371,
      readHistoryLines: 200,
      reason: 'background_subagent',
      createdAt: new Date().toISOString(),
    });

    const richDelivered = [];
    const plainDelivered = [];
    let screenText = `${initialReply}\n> \n● [21:57:00] 1h 4m timer running\n? for shortcuts`;
    const mockHc = {
      async get() {
        return {
          address: 't15t',
          name: 'backend-chief',
          state: 'live',
          turn: 371,
          created_ms: 1797649699633,
          status: { app: 'antigravity', state: 'working' },
          status_ms: 1798168979088,
          cwd: '/Volumes/Dev/code/Eva',
        };
      },
      async read() {
        return { text: screenText };
      },
    };
    const stabilityMap = new Map();
    const runTick = async () => {
      const fresh = await watchStore.read('backend-chief');
      return processWatchTicket(fresh, {
        watchStore,
        watermarkStore,
        stabilityMap,
        hcClientFactory: () => mockHc,
        notifyRunner: async (args) => {
          plainDelivered.push(args);
          return { ok: true };
        },
        richDeliverer: async (opts) => {
          richDelivered.push(opts);
          return { delivered: true, eventId: `ev_${richDelivered.length}` };
        },
        logger: () => {},
      });
    };

    // 1. Mid-tool <hc from> turn must NOT leak
    const midToolLines = [
      ...baseLines,
      JSON.stringify({
        step_index: 5984,
        type: 'USER_INPUT',
        created_at: '2026-12-25T04:41:48Z',
        content: '<USER_REQUEST>\n<hc from="t1cv creative-chief">Mac rc109 单程升级</hc>\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 5985,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-25T04:41:49Z',
        content: '正在核实代码…',
        tool_calls: [{ name: 'run_command' }],
      }),
      JSON.stringify({
        step_index: 5986,
        type: 'GENERIC',
        created_at: '2026-12-25T04:41:57Z',
        content: 'checked',
      }),
    ];
    await writeFile(transcriptPath, midToolLines.join('\n') + '\n', 'utf8');
    for (let i = 0; i < 4; i++) {
      await runTick();
    }
    assert.equal(richDelivered.length, 0);
    assert.equal(plainDelivered.length, 0);

    // 2. Settled KYLON_CARD turn delivers via richDeliverer after 2 stable ticks and clears stale sentText
    const cardLines = [
      ...midToolLines,
      JSON.stringify({
        step_index: 5990,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-25T04:42:15Z',
        content: cardReply,
      }),
    ];
    await writeFile(transcriptPath, cardLines.join('\n') + '\n', 'utf8');
    screenText = `${cardReply}\n> \n● [21:57:00] 1h 4m timer running\n? for shortcuts`;

    await runTick();
    assert.equal(richDelivered.length, 0);
    const cardRes = await runTick();
    assert.equal(cardRes.action, 'progress_delivered');
    assert.equal(cardRes.hasCard, true);
    assert.equal(richDelivered.length, 1);
    assert.equal(richDelivered[0].cardSpecs.length, 1);
    assert.match(richDelivered[0].cardSpecs[0].question, /Schema 11→12/);
    const updatedTicket = await watchStore.read('backend-chief');
    assert.equal(updatedTicket.sentText, '');

    // 3. Subsequent ticks with no new turn must NOT re-deliver the old sentText reply or duplicate the card
    for (let i = 0; i < 4; i++) {
      await runTick();
    }
    assert.equal(richDelivered.length, 1);
    assert.equal(plainDelivered.length, 0);

    // 4. A third turn (SYSTEM_MESSAGE timer at 23:01) settles while still working -> delivered cleanly
    const timerLines = [
      ...cardLines,
      JSON.stringify({
        step_index: 5995,
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-25T05:01:20Z',
        content: 'Timer fired: 23:01 push rc320',
      }),
      JSON.stringify({
        step_index: 6007,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-25T05:02:17Z',
        content: timerReply,
      }),
    ];
    await writeFile(transcriptPath, timerLines.join('\n') + '\n', 'utf8');
    screenText = `${timerReply}\n> \n● [23:02:12] gh run watch 51728698600 running\n? for shortcuts`;

    for (let i = 0; i < 3; i++) {
      await runTick();
    }
    assert.equal(plainDelivered.length, 1);
    assert.match(plainDelivered[0][1], /loafboard-web-v0\.1\.0-rc320/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('scanBoundSessionsForAsyncWakeups catches new settled turns and KYLON_CARD via transcript growth even when hc stays working with frozen turn and status_ms', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-async-frozen-working-'));
  try {
    const transcriptPath = join(dir, 'transcript_full.jsonl');
    const oldReply = '明白，保持原计划 23:01 准点推 rc320。';
    const cardReply = [
      'Mac rc109 单程升级需你确认。',
      'KYLON_CARD_BEGIN',
      '{"question":"Mac rc109 怎么安排？","options":["照原计划全推","先按住 Mac"],"submitLabel":"确认"}',
      'KYLON_CARD_END',
    ].join('\n');

    const lines1 = [
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        created_at: '2026-12-25T04:26:39Z',
        content: '<USER_REQUEST>\n稳妥一点\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-25T04:26:45Z',
        content: oldReply,
      }),
    ];
    await writeFile(transcriptPath, lines1.join('\n') + '\n', 'utf8');

    const watermarkStore = createWatermarkStore(join(dir, 'watermarks'));
    await watermarkStore.markDelivered('backend-chief', {
      turn: 371,
      statusMs: 1798168979088,
      deliveredReply: oldReply,
      transcriptPath,
      transcriptCreatedMs: 1797649699633,
    });

    const config = {
      hcBin: 'mock-hc',
      readHistoryLines: 200,
      projects: [{ roomId: 'room_loaf', roomName: 'loaf-coding', repoPath: '/Volumes/Dev/code/Eva' }],
      routes: [{ id: 'r_be', match: { roomId: 'room_loaf', threadRootId: 'thr_be' }, target: 'backend-chief' }],
    };

    let readCount = 0;
    let screenText = `${oldReply}\n> \n● [21:57:00] 1h 4m timer running\n? for shortcuts`;
    const mockHcFactory = () => ({
      async get() {
        return {
          address: 't15t',
          name: 'backend-chief',
          state: 'live',
          turn: 371,
          created_ms: 1797649699633,
          status: { app: 'antigravity', state: 'working' },
          status_ms: 1798168979088,
          cwd: '/Volumes/Dev/code/Eva',
        };
      },
      async read() {
        readCount++;
        return { text: screenText };
      },
    });

    const richDelivered = [];
    const asyncStabilityMap = new Map();
    const runScan = () =>
      scanBoundSessionsForAsyncWakeups({
        config,
        watermarkStore,
        asyncStabilityMap,
        hcClientFactory: mockHcFactory,
        notifyRunner: async () => ({ ok: true }),
        richDeliverer: async (opts) => {
          richDelivered.push(opts);
          return { delivered: true, eventId: `ev_${richDelivered.length}` };
        },
        logger: () => {},
      });

    // 1. Unchanged transcript -> fast-path skip with zero hc.read calls
    assert.deepEqual(await runScan(), []);
    assert.equal(readCount, 0);

    // 2. Non-prose metadata append -> checked once, no delivery, watermark file stat cached so next tick skips hc.read
    const lines2 = [
      ...lines1,
      JSON.stringify({
        step_index: 3,
        type: 'CHECKPOINT',
        created_at: '2026-12-25T04:35:00Z',
        content: 'checkpoint',
      }),
    ];
    await writeFile(transcriptPath, lines2.join('\n') + '\n', 'utf8');
    await runScan();
    assert.equal(richDelivered.length, 0);
    const readsAfterMeta = readCount;
    assert.equal(readsAfterMeta, 1);
    await runScan();
    assert.equal(readCount, readsAfterMeta);

    // 2b. Mid-tool unsettled append must NOT deliver or leak prose
    const lines2b = [
      ...lines2,
      JSON.stringify({
        step_index: 4,
        type: 'USER_INPUT',
        created_at: '2026-12-25T04:41:48Z',
        content: '<USER_REQUEST>\n<hc from="t1cv creative-chief">Mac rc109</hc>\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-25T04:41:49Z',
        content: '正在核实中…',
        tool_calls: [{ name: 'run_command' }],
      }),
      JSON.stringify({
        step_index: 6,
        type: 'GENERIC',
        created_at: '2026-12-25T04:41:55Z',
        content: 'tool output',
      }),
    ];
    await writeFile(transcriptPath, lines2b.join('\n') + '\n', 'utf8');
    await runScan();
    await runScan();
    assert.equal(richDelivered.length, 0);

    // 3. New settled turn with KYLON_CARD -> delivered cleanly after 2 stable ticks despite frozen turn=371 & status_ms
    const lines3 = [
      ...lines2b,
      JSON.stringify({
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-25T04:42:15Z',
        content: cardReply,
      }),
    ];
    await writeFile(transcriptPath, lines3.join('\n') + '\n', 'utf8');
    screenText = `${cardReply}\n> \n● [21:57:00] 1h 4m timer running\n? for shortcuts`;

    const r1 = await runScan();
    assert.equal(r1[0].action, 'stabilizing');
    assert.equal(richDelivered.length, 0);

    const r2 = await runScan();
    assert.equal(r2[0].action, 'async_delivered');
    assert.equal(r2[0].hasCard, true);
    assert.equal(richDelivered.length, 1);
    assert.equal(richDelivered[0].cardSpecs.length, 1);
    assert.match(richDelivered[0].cardSpecs[0].question, /Mac rc109/);

    // 4. Subsequent tick with unchanged transcript skips hc.read cleanly and never duplicates
    const readsAfterDeliver = readCount;
    assert.deepEqual(await runScan(), []);
    assert.equal(readCount, readsAfterDeliver);
    assert.equal(richDelivered.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('processWatchTicket delivers >512 KiB human reply first and then delivers back-to-back trailing peer turn on next tick', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-watchd-trailing-'));
  try {
    const transcriptPath = join(dir, 'transcript_full.jsonl');

    const sentPrompt = 'OK，我测试了一下 debug 版本，录了两段屏，整理一下问题和方案。';
    const proposalReply = '两段录屏完整看完了。\n\n### 第一批与第二批方案\n' + '详细方案内容。'.repeat(550);
    const peerPrompt = '<hc from="t15t backend-chief">同步防撞留账：确认不动区零重叠</hc>';
    const peerReply = '已与 backend-chief 完成防撞核对：100% 零重叠，等你对上面两批方案拍板后再开工。';

    const toolBlob = 'z'.repeat(65 * 1024);
    const lines = [
      JSON.stringify({
        step_index: 9308,
        type: 'USER_INPUT',
        created_at: '2026-12-28T01:54:57Z',
        content: `<USER_REQUEST>\n${sentPrompt}\n</USER_REQUEST>`,
      }),
      ...Array.from({ length: 10 }, (_, idx) =>
        JSON.stringify({
          step_index: 9309 + idx,
          type: 'GENERIC',
          created_at: '2026-12-28T02:00:55Z',
          content: `tool-${idx}\n${toolBlob}`,
        })
      ),
      JSON.stringify({
        step_index: 9366,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-28T02:02:12Z',
        content: proposalReply,
      }),
      JSON.stringify({
        step_index: 9367,
        type: 'USER_INPUT',
        created_at: '2026-12-28T02:03:25Z',
        content: `<USER_REQUEST>\n${peerPrompt}\n</USER_REQUEST>`,
      }),
      JSON.stringify({
        step_index: 9370,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-28T02:03:43Z',
        content: peerReply,
      }),
    ];
    await writeFile(transcriptPath, lines.join('\n') + '\n', 'utf8');

    const watchStore = createWatchStore(join(dir, 'watches'));
    const watermarkStore = createWatermarkStore(join(dir, 'watermarks'));
    await watermarkStore.write('ux-chief', {
      transcriptPath,
      transcriptCreatedMs: 1797593015138,
    });
    await watchStore.write('ux-chief', {
      hcBin: 'mock-hc',
      target: 'ux-chief',
      roomId: '4920637f1f90',
      threadRootId: '93e03284520d',
      beforeText: '',
      sentText: sentPrompt,
      sentAtMs: Date.parse('2026-12-28T01:54:57Z'),
      lastDeliveredText: '',
      expectedTurn: 295,
      readHistoryLines: 200,
      reason: 'timeout',
      createdAt: new Date().toISOString(),
    });

    const deliveredOrder = [];
    const mockHc = {
      async get() {
        return {
          address: 't1ux',
          name: 'ux-chief',
          state: 'live',
          turn: 296,
          created_ms: 1797593015138,
          argv: ['agy'],
          status: { app: 'antigravity', state: 'done', msg: peerReply },
          status_ms: Date.parse('2026-12-28T02:03:45Z'),
          cwd: '/Volumes/Dev/code/Eva',
        };
      },
      async read() {
        return { text: `${peerReply}\n> \n? for shortcuts` };
      },
    };
    const stabilityMap = new Map();
    const runTick = async () => {
      const fresh = await watchStore.read('ux-chief');
      return processWatchTicket(fresh, {
        watchStore,
        watermarkStore,
        stabilityMap,
        hcClientFactory: () => mockHc,
        notifyRunner: async (args) => {
          deliveredOrder.push({ mode: 'plain', text: args[1] });
          return { ok: true };
        },
        richDeliverer: async (opts) => {
          deliveredOrder.push({ mode: 'rich', text: opts.text });
          return { delivered: true, eventId: `ev_${deliveredOrder.length}` };
        },
        logger: () => {},
      });
    };

    // Tick 1: delivers Ray's >512 KiB proposal reply via richDeliverer and retains ticket for the trailing peer turn
    const r1 = await runTick();
    assert.equal(r1.action, 'final_delivered_trailing_pending');
    assert.equal(deliveredOrder.length, 1);
    assert.equal(deliveredOrder[0].mode, 'rich');
    assert.equal(deliveredOrder[0].text, proposalReply);
    const retained = await watchStore.read('ux-chief');
    assert.ok(retained);
    assert.equal(retained.sentText, '');
    assert.equal(retained.lastDeliveredText, proposalReply);

    // Tick 2: delivers the trailing peer sync reply and clears the watch ticket
    const r2 = await runTick();
    assert.equal(r2.action, 'final_delivered');
    assert.equal(deliveredOrder.length, 2);
    assert.equal(deliveredOrder[1].mode, 'plain');
    assert.equal(deliveredOrder[1].text, peerReply);
    assert.equal(await watchStore.read('ux-chief'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('scanBoundSessionsForAsyncWakeups delivers replies sharing a closing tagline and sequentially drains 3 back-to-back turns without skipping', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-watchd-burst-'));
  try {
    const transcriptPath = join(dir, 'transcript_full.jsonl');
    const turn0 = '发版前加固小单已全绿落盘主干。\n\n现在没有要你做的。';
    const turn1 = '第四刀第四片已在本地完成写码并拉起双审。\n\n现在没有要你做的。';
    const turn2 = '我已接手 #2705（FB-R626E4），完整根因、方案与 3 个待你拍板的点如下：1A / 1B。';
    const turn3 = '（异步小同步：两路并行复审已全部收齐，以上 #2705 的 3 个拍板项等你随时回复。）';

    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-29T02:00:00Z', content: '<USER_REQUEST>\nu0\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-29T02:01:01Z', content: turn0 }),
        JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-12-29T02:16:18Z', content: '<USER_REQUEST>\nu1\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', created_at: '2026-12-29T02:17:33Z', content: turn1 }),
        JSON.stringify({ step_index: 5, type: 'USER_INPUT', created_at: '2026-12-29T02:26:56Z', content: '<USER_REQUEST>\n#2705\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', created_at: '2026-12-29T02:27:40Z', content: turn2 }),
        JSON.stringify({ step_index: 7, type: 'USER_INPUT', created_at: '2026-12-29T02:28:53Z', content: '<USER_REQUEST>\n<hc from="t1x7">review2</hc>\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 8, type: 'PLANNER_RESPONSE', created_at: '2026-12-29T02:29:32Z', content: turn3 }),
      ].join('\n') + '\n',
      'utf8'
    );

    const watermarkStore = createWatermarkStore(join(dir, 'watermarks'));
    await watermarkStore.markDelivered('creative-chief-2', {
      turn: 215,
      statusMs: Date.parse('2026-12-29T02:01:05Z'),
      deliveredReply: turn0,
      transcriptPath,
      transcriptCreatedMs: 1798426698464,
    });

    const config = {
      hcBin: 'mock-hc',
      readHistoryLines: 200,
      projects: [{ roomId: 'room_loaf', roomName: 'loaf-coding', repoPath: '/Volumes/Dev/code/Eva' }],
      routes: [
        {
          target: 'creative-chief-2',
          match: { roomId: 'room_loaf', threadRootId: 'thr_c2' },
        },
      ],
    };

    const delivered = [];
    const mockHc = {
      async get() {
        return {
          address: 't1tq',
          name: 'creative-chief-2',
          state: 'live',
          turn: 219,
          created_ms: 1798426698464,
          status: { app: 'antigravity', state: 'done', msg: turn3 },
          status_ms: Date.parse('2026-12-29T02:29:35Z'),
          cwd: '/Volumes/Dev/wt/rv-one-rule',
        };
      },
      async read() {
        return { text: `${turn3}\n> \n? for shortcuts` };
      },
    };
    const asyncStabilityMap = new Map();
    const runScan = () =>
      scanBoundSessionsForAsyncWakeups({
        config,
        watermarkStore,
        asyncStabilityMap,
        hcClientFactory: () => mockHc,
        notifyRunner: async (args) => {
          delivered.push(args[1]);
          return { ok: true };
        },
        richDeliverer: async (opts) => {
          delivered.push(opts.text);
          return { delivered: true, eventId: `ev_${delivered.length}` };
        },
        logger: () => {},
      });

    // Tick 1 -> delivers turn1 (even though it shares the same "现在没有要你做的。" closing line as turn0!)
    const s1 = await runScan();
    assert.equal(s1[0].action, 'async_delivered');
    // Tick 2 -> delivers turn2 (#2705 full proposal!)
    const s2 = await runScan();
    assert.equal(s2[0].action, 'async_delivered');
    // Tick 3 -> delivers turn3 (subagent sync) and stamps final EOF watermark
    const s3 = await runScan();
    assert.equal(s3[0].action, 'async_delivered');
    // Tick 4 -> nothing left to deliver, zero duplicates
    const s4 = await runScan();
    assert.deepEqual(s4, []);

    assert.deepEqual(delivered, [turn1, turn2, turn3]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
