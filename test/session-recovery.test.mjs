import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isBareShellSession,
  isRestartStoppedSession,
  needsRestartRecovery,
  extractSessionIdFromTranscriptPath,
  captureResumeMeta,
  buildResumeArgv,
  attemptRestartRecovery,
} from '../src/session-recovery.mjs';
import { createWatermarkStore } from '../src/watermark-store.mjs';
import { forwardToChief } from '../src/router.mjs';

test('session-recovery: isBareShellSession strictly distinguishes post-reboot bare shell from live CLI agents running shell commands', () => {
  // Post-reboot keep:true slot respawned as bare zsh
  assert.equal(
    isBareShellSession({
      state: 'live',
      pid: 915,
      argv: ['/bin/zsh', '-l'],
      foreground: { name: 'zsh', pid: 915, argv: ['/bin/zsh', '-l'] },
      status: null,
    }),
    true
  );

  // Live CLI agent temporarily running a child zsh command -> MUST be false!
  assert.equal(
    isBareShellSession({
      state: 'live',
      pid: 1000,
      argv: ['agy', '--model', 'gemini-4-neon'],
      foreground: { name: 'zsh', pid: 1055, argv: ['/bin/zsh', '-c', 'npm test'] },
      status: { app: 'antigravity', state: 'working' },
    }),
    false
  );

  // Live CLI agent with no status yet but child pid != root pid -> MUST be false!
  assert.equal(
    isBareShellSession({
      state: 'live',
      pid: 1000,
      argv: ['claude'],
      foreground: { name: 'zsh', pid: 1055 },
      status: null,
    }),
    false
  );

  // Intentionally exited session (reason != stopped_by_restart) -> MUST NOT trigger restart recovery!
  assert.equal(isRestartStoppedSession({ state: 'finished', reason: 'exited', exit_code: 0 }), false);
  assert.equal(needsRestartRecovery({ state: 'finished', reason: 'exited', exit_code: 0 }), false);
  assert.equal(needsRestartRecovery({ state: 'finished', reason: 'stopped_by_restart' }), true);
});

test('session-recovery: extractSessionIdFromTranscriptPath and buildResumeArgv handle agy, claude, and codex', () => {
  const uuidA = '11111111-1111-4111-8111-111111111111';
  const uuidB = '22222222-2222-4222-8222-222222222222';
  const uuidC = '33333333-3333-4333-8333-333333333333';

  assert.equal(
    extractSessionIdFromTranscriptPath(`/Users/demo/.gemini/antigravity-cli/brain/${uuidA}/.system_generated/logs/transcript_full.jsonl`),
    uuidA
  );
  assert.equal(
    extractSessionIdFromTranscriptPath(`/Users/demo/.claude/projects/-tmp-demo/${uuidB}.jsonl`),
    uuidB
  );
  assert.equal(
    extractSessionIdFromTranscriptPath(`/Users/demo/.codex/sessions/2026/12/16/rollout-2026-12-16T08-00-00-${uuidC}.jsonl`),
    uuidC
  );

  assert.deepEqual(
    buildResumeArgv({ provider: 'agy', sessionId: uuidA, model: 'gemini-4-neon-xhigh', permission: 'bypass' }),
    ['agy', '--dangerously-skip-permissions', '--model', 'gemini-4-neon-xhigh', '--resume', uuidA]
  );
  assert.deepEqual(
    buildResumeArgv({ provider: 'claude', sessionId: uuidB, model: 'claude-opus-5-5', effort: 'high', permission: 'bypass' }),
    ['claude', '--dangerously-skip-permissions', '--model', 'claude-opus-5-5', '--effort', 'high', '--resume', uuidB]
  );
  assert.deepEqual(
    buildResumeArgv({ provider: 'codex', sessionId: uuidC, model: 'gpt-6.3-astra', permission: 'bypass' }),
    ['codex', 'resume', uuidC, '-m', 'gpt-6.3-astra', '--dangerously-bypass-approvals-and-sandbox']
  );

  // captureResumeMeta never overwrites valid metadata with a bare-shell snapshot
  const existing = { provider: 'agy', sessionId: uuidA, cwd: '/tmp/demo-repo', model: 'gemini-4-neon-xhigh' };
  const preserved = captureResumeMeta({
    info: { state: 'live', pid: 915, argv: ['/bin/zsh', '-l'], foreground: { name: 'zsh', pid: 915 }, status: null },
    existingMeta: existing,
  });
  assert.deepEqual(preserved, existing);
});

test('session-recovery: forwardToChief auto-recovers bare-shell keep:true slot in-place and respawns stopped_by_restart slot while blocking unrecoverable bare shells', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-recovery-test-'));
  try {
    const wmStore = createWatermarkStore(join(dir, 'watermarks'));
    const uuidA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const uuidB = 'bbbbbbbb-2222-4222-8222-222222222222';
    const config = {
      readHistoryLines: 100,
      waitChunkSeconds: 5,
      maxWaitRounds: 1,
      earlyReplyCheckSeconds: 0,
      spawnPresets: {
        agy: { cmd: ['/usr/local/bin/agy', '--dangerously-skip-permissions'] },
        claude: { cmd: ['/usr/local/bin/claude', '--dangerously-skip-permissions'] },
      },
      projects: [{ roomId: 'room_proj', roomName: 'demo-coding', repoPath: '/tmp/demo-repo', herdrSpaceId: 'space_1' }],
    };

    // 1. Bare shell (`keep: true` rebooted to zsh) -> runs `cd ... && exec agy --resume` in-place, dismisses banner, then delivers user prompt!
    await wmStore.markDelivered('chief-agy', {
      turn: 5,
      statusMs: 1000,
      deliveredReply: 'previous reply',
      transcriptPath: `/Users/demo/.gemini/antigravity-cli/brain/${uuidA}/.system_generated/logs/transcript_full.jsonl`,
      resumeMeta: { provider: 'agy', sessionId: uuidA, cwd: '/tmp/demo-repo', model: 'gemini-4-neon-xhigh', permission: 'bypass', keep: true },
    });

    let agyRecovered = false;
    const agySends = [];
    const agyKeys = [];
    const fakeHcAgy = {
      async get() {
        if (!agyRecovered) {
          return {
            address: 't10',
            name: 'chief-agy',
            state: 'live',
            pid: 915,
            argv: ['/bin/zsh', '-l'],
            cwd: '/Users/demo',
            foreground: { name: 'zsh', pid: 915, argv: ['/bin/zsh', '-l'] },
            status: null,
            keep: true,
          };
        }
        return {
          address: 't10',
          name: 'chief-agy',
          state: 'live',
          pid: 915,
          cwd: '/tmp/demo-repo',
          foreground: { name: 'agy', pid: 915, cwd: '/tmp/demo-repo' },
          status: { app: 'antigravity', state: 'idle' },
          turn: 6,
          keep: true,
        };
      },
      async send(_target, text) {
        agySends.push(text);
        if (text.includes('exec ') && text.includes(uuidA)) {
          agyRecovered = true;
          return { wait: { ended: true } };
        }
        return { wait: { ended: true, reason: 'done' } };
      },
      async read() {
        if (agySends.length === 1) return { text: 'esc to dismiss\n? for shortcuts' };
        return { text: '> check status\nRecovered cleanly and checked status.' };
      },
      async keys(_target, k) {
        agyKeys.push(k);
      },
    };

    const resAgy = await forwardToChief({
      userText: 'check status',
      parsed: { workspaceId: 'ws_1', roomId: 'room_proj', threadRootId: 'thr_1' },
      route: { target: 'chief-agy', mode: 'reply', match: { roomId: 'room_proj', threadRootId: 'thr_1' } },
      config,
      hc: fakeHcAgy,
      feedback: null,
      watermarkStore: wmStore,
    });
    assert.equal(agySends.length, 2);
    assert.match(agySends[0], /cd '\/tmp\/demo-repo' && exec '\/usr\/local\/bin\/agy'.*'--resume' 'aaaaaaaa-1111-4111-8111-111111111111'/);
    assert.equal(agySends[1], 'check status');
    assert.deepEqual(agyKeys, [['esc']]);
    assert.match(resAgy.text, /Recovered cleanly/);

    // 2. stopped_by_restart Claude session -> prefers live watermark UUID over stale argv UUID, runs hc.rm + hc.run, then delivers prompt!
    await wmStore.markDelivered('chief-claude', {
      turn: 20,
      statusMs: 2000,
      deliveredReply: 'done',
      transcriptPath: `/Users/demo/.claude/projects/-tmp-demo-repo/${uuidB}.jsonl`,
    });
    let claudeRespawned = false;
    let rmCalled = false;
    let runOpts = null;
    const fakeHcClaude = {
      async get() {
        if (!claudeRespawned) {
          return {
            address: 't20',
            name: 'chief-claude',
            state: 'finished',
            reason: 'stopped_by_restart',
            cwd: '/tmp/demo-repo',
            argv: ['claude', '--model', 'claude-opus-5-5', '--effort', 'high', '--resume', '99999999-9999-4999-8999-999999999999'],
            labels: { kylon_room: 'room_proj', kylon_thread: 'thr_2' },
          };
        }
        return {
          address: 't21',
          name: 'chief-claude',
          state: 'live',
          cwd: '/tmp/demo-repo',
          status: { app: 'claude-code', state: 'done' },
          turn: 1,
        };
      },
      async rm() {
        rmCalled = true;
      },
      async run(opts) {
        runOpts = opts;
        claudeRespawned = true;
      },
      async read() {
        return { text: '' };
      },
      async send() {
        return { wait: { ended: true, reason: 'done' } };
      },
    };
    const recClaude = await attemptRestartRecovery({
      target: 'chief-claude',
      info: await fakeHcClaude.get(),
      route: { target: 'chief-claude', match: { roomId: 'room_proj', threadRootId: 'thr_2' } },
      project: config.projects[0],
      config,
      hc: fakeHcClaude,
      watermarkStore: wmStore,
      bootTimeoutMs: 2000,
      bootPollMs: 20,
    });
    assert.equal(recClaude.recovered, true);
    assert.equal(recClaude.mode, 'respawn_stopped');
    assert.equal(rmCalled, true);
    assert.ok(runOpts.argv.includes(uuidB)); // Live watermark UUID won over stale argv UUID!
    assert.ok(!runOpts.argv.includes('99999999-9999-4999-8999-999999999999'));
    assert.equal(runOpts.labels['herdr.space'], 'space_1');

    // 3. Unrecoverable bare shell (no UUID anywhere) -> MUST refuse safely and NEVER type user text into zsh!
    const orphanSends = [];
    const fakeHcOrphan = {
      async get() {
        return { state: 'live', pid: 400, argv: ['/bin/zsh', '-l'], foreground: { name: 'zsh', pid: 400 }, status: null };
      },
      async send(_t, text) {
        orphanSends.push(text);
      },
    };
    const orphanRes = await forwardToChief({
      userText: 'rm -rf something or normal chinese text',
      parsed: { workspaceId: 'ws_1', roomId: 'room_proj', threadRootId: 'thr_3' },
      route: { target: 'chief-orphan', mode: 'reply', match: { roomId: 'room_proj', threadRootId: 'thr_3' } },
      config,
      hc: fakeHcOrphan,
      feedback: null,
      watermarkStore: wmStore,
    });
    assert.equal(orphanSends.length, 0);
    assert.match(orphanRes.text, /已拦截本次投递/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
