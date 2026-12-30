import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isMedia400ErrorText,
  recordMedia400Observation,
  buildMediaRewindCardPayload,
  parseMediaRewindCardInteraction,
  handleMediaRewindCardInteraction,
} from '../src/media-400-recovery.mjs';
import { createWatermarkStore } from '../src/watermark-store.mjs';
import { scanBoundSessionsForAsyncWakeups } from '../bin/herdr-watchd.mjs';

test('media-400 streak detection alerts once at threshold=2 and resets on healthy turn', () => {
  assert.equal(isMedia400ErrorText('API error: INVALID_ARGUMENT (code 400)'), true);
  assert.equal(isMedia400ErrorText('file or media data is empty, corrupted, or malformed'), true);
  assert.equal(isMedia400ErrorText('rate limit exceeded 429'), false);

  // 1st error: count=1, no alert yet
  const s1 = recordMedia400Observation(null, {
    isError: true,
    isMedia400: true,
    statusMs: 1000,
    turn: 440,
    errorSnippet: 'INVALID_ARGUMENT (code 400)',
  });
  assert.equal(s1.shouldAlert, false);
  assert.equal(s1.nextState.consecutiveCount, 1);

  // Same statusMs again: deduped
  const dup = recordMedia400Observation(s1.nextState, {
    isError: true,
    isMedia400: true,
    statusMs: 1000,
    turn: 440,
    errorSnippet: 'INVALID_ARGUMENT (code 400)',
  });
  assert.equal(dup.changed, false);
  assert.equal(dup.shouldAlert, false);

  // 2nd distinct error: triggers alert once
  const s2 = recordMedia400Observation(s1.nextState, {
    isError: true,
    isMedia400: true,
    statusMs: 2000,
    turn: 441,
    errorSnippet: 'INVALID_ARGUMENT (code 400)',
  });
  assert.equal(s2.shouldAlert, true);
  assert.equal(s2.nextState.consecutiveCount, 2);
  assert.equal(s2.nextState.alerted, true);

  // 3rd error: still poisoned, no duplicate card
  const s3 = recordMedia400Observation(s2.nextState, {
    isError: true,
    isMedia400: true,
    statusMs: 3000,
    turn: 442,
    errorSnippet: 'INVALID_ARGUMENT (code 400)',
  });
  assert.equal(s3.shouldAlert, false);
  assert.equal(s3.nextState.consecutiveCount, 3);

  // Healthy turn resets streak cleanly
  const reset = recordMedia400Observation(s3.nextState, { isError: false });
  assert.equal(reset.changed, true);
  assert.equal(reset.nextState.consecutiveCount, 0);
  assert.equal(reset.nextState.alerted, false);
});

test('herdr-watchd pushes 1-tap media-400 rewind card on 2nd consecutive error and dedupes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-media400-watchd-'));
  try {
    const watermarkStore = createWatermarkStore(join(dir, 'wm'));
    await watermarkStore.write('ux-chief', { lastDeliveredTurn: 9, lastDeliveredStatusMs: 5000 });
    let currentStatusMs = 10000;
    let currentTurn = 10;

    const mockHc = {
      async get() {
        return {
          state: 'live',
          turn: currentTurn,
          status_ms: currentStatusMs,
          status: {
            app: 'antigravity',
            state: 'error',
            msg: 'INVALID_ARGUMENT (code 400): file or media data is empty, corrupted, or malformed',
          },
        };
      },
      async read() {
        return { text: 'Error: INVALID_ARGUMENT (code 400)' };
      },
    };

    const config = {
      hcBin: 'mock-hc',
      routes: [
        {
          id: 'r-ux',
          match: { roomId: 'room_1', threadRootId: 'thr_ux' },
          target: 'ux-chief',
        },
      ],
    };

    const richCalls = [];
    const commonOpts = {
      config,
      watermarkStore,
      watchStore: { async list() { return []; } },
      asyncStabilityMap: new Map(),
      hcClientFactory: () => mockHc,
      richDeliverer: async (payload) => {
        richCalls.push(payload);
        return { delivered: true, eventId: 'evt_m400' };
      },
      notifyRunner: async () => {},
      logger: () => {},
    };

    // 1st media-400 error -> tracked, no card yet
    await scanBoundSessionsForAsyncWakeups(commonOpts);
    assert.equal(richCalls.length, 0);

    // 2nd distinct media-400 error -> proactively pushes 1-tap rewind card
    currentStatusMs = 20000;
    currentTurn = 11;
    const res2 = await scanBoundSessionsForAsyncWakeups(commonOpts);
    assert.equal(richCalls.length, 1);
    assert.equal(richCalls[0].cardSpecs.length, 1);
    assert.match(richCalls[0].cardSpecs[0].fallbackText, /\[media-rewind:ux-chief:steps=2\]/);
    assert.ok(res2.some((r) => r.action === 'media_400_rewind_notified'));

    // 3rd media-400 error -> deduped, no extra card
    currentStatusMs = 30000;
    currentTurn = 12;
    await scanBoundSessionsForAsyncWakeups(commonOpts);
    assert.equal(richCalls.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('handleMediaRewindCardInteraction enforces ownership guard, runs Antigravity /rewind, and rejects non-agy cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-media400-click-'));
  try {
    const watermarkStore = createWatermarkStore(join(dir, 'wm'));
    const payload = buildMediaRewindCardPayload({
      target: 'ux-chief',
      info: { status: { app: 'antigravity', state: 'error' } },
      consecutiveCount: 2,
      errorSnippet: 'INVALID_ARGUMENT (code 400)',
    });

    const clickText = `UI card summary: ${payload.cardSpec.fallbackText}\nInteraction: Ray clicked "原地回退 2 步并验证恢复（不改代码）"`;
    const parsed = parseMediaRewindCardInteraction(clickText);
    assert.deepEqual(parsed, { decision: 'rewind', target: 'ux-chief', steps: 2 });

    // 1. Cross-session spoof rejected mechanically
    const spoofReply = await handleMediaRewindCardInteraction(clickText, {
      route: { target: 'backend-chief' },
      hc: {},
      watermarkStore,
      sleepFn: async () => {},
    });
    assert.match(spoofReply, /安全拒绝/);

    // 2. Dismiss leaves session untouched
    const dismissText = `UI card summary: ${payload.cardSpec.fallbackText}\nInteraction: Ray clicked "暂不回退，保持现场不动"`;
    const dismissReply = await handleMediaRewindCardInteraction(dismissText, {
      route: { target: 'ux-chief' },
      hc: {},
      watermarkStore,
      sleepFn: async () => {},
    });
    assert.match(dismissReply, /保持 `ux-chief` 现场不动/);

    // 3. Non-Antigravity session safely refuses auto-/rewind and suggests !switch
    const claudeReply = await handleMediaRewindCardInteraction(clickText, {
      route: { target: 'ux-chief' },
      hc: {
        async get() {
          return { state: 'live', status: { app: 'claude-code', state: 'error' } };
        },
      },
      watermarkStore,
      sleepFn: async () => {},
    });
    assert.match(claudeReply, /!switch --fresh/);

    // 4. Happy-path Antigravity /rewind drives menu, clears prefill, resets watermark, probes recovery
    const sent = [];
    const keys = [];
    let postState = 'error';
    const mockHc = {
      async get() {
        return { state: 'live', status: { app: 'antigravity', state: postState, msg: '' } };
      },
      async send(target, text, opts) {
        sent.push({ target, text, opts });
        if (text !== '/rewind') postState = 'done';
        return { wait: { status: postState } };
      },
      async read() {
        return { text: 'Rewind Conversation\n\n  turn 1\n  turn 2\n> (current)\n' };
      },
      async keys(target, k) {
        keys.push({ target, k });
      },
    };

    await watermarkStore.write('ux-chief', {
      media400State: { consecutiveCount: 2, alerted: true, lastErrorStatusMs: 20000 },
    });
    const okReply = await handleMediaRewindCardInteraction(clickText, {
      route: { target: 'ux-chief' },
      hc: mockHc,
      watermarkStore,
      sleepFn: async () => {},
    });
    assert.match(okReply, /已原地回退 `ux-chief` 2 个回合/);
    assert.equal(sent[0].text, '/rewind');
    assert.deepEqual(keys[0].k, ['up', 'up', 'enter']);
    assert.deepEqual(keys[1].k, ['ctrl+u']);
    assert.match(sent[1].text, /已恢复待命/);
    const wmAfter = await watermarkStore.read('ux-chief');
    assert.equal(wmAfter.media400State.consecutiveCount, 0);
    assert.equal(wmAfter.media400State.alerted, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
