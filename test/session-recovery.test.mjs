import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isBareShellSession,
  isRestartStoppedSession,
  needsRestartRecovery,
  isHcIdShapedName,
  isValidHcName,
  deriveValidHcName,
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

test('session-recovery: derives valid hc --name for ID-shaped targets and adopts already-resumed live sessions on stopped/missing slots', async () => {
  assert.equal(isHcIdShapedName('t7'), true);
  assert.equal(isHcIdShapedName('t1rw'), true);
  assert.equal(isHcIdShapedName('macbook/t4n'), true);
  assert.equal(isHcIdShapedName('creative-chief-2'), false);
  assert.equal(isValidHcName('t1rw'), false);
  assert.equal(isValidHcName('creative-chief-2'), true);
  assert.equal(
    deriveValidHcName({ target: 't1rw', route: { title: 'creative-chief-2 — loaf-coding' } }),
    'creative-chief-2'
  );
  assert.equal(deriveValidHcName({ target: 't1rw', route: { title: '中文标题' } }), 'session-t1rw');

  const dir = await mkdtemp(join(tmpdir(), 'herdr-recovery-idname-'));
  try {
    const wmStore = createWatermarkStore(join(dir, 'watermarks'));
    const configPath = join(dir, 'routes.json');
    const uuid = '758f813e-4da0-467c-83dd-7ccfb7b4f84d';

    const seedRoutes = async (target = 't1rw') => {
      await writeFile(
        configPath,
        JSON.stringify(
          {
            projects: [{ roomId: 'room_loaf', roomName: 'loaf-coding', repoPath: '/Volumes/Dev/code/Eva', herdrSpaceId: 'space_1' }],
            routes: [
              {
                id: 'loaf-coding-t1rw-7f78e0',
                match: { roomId: 'room_loaf', roomName: 'loaf-coding', threadRootId: 'thr_c2' },
                target,
                title: 'creative-chief-2 — loaf-coding',
                mode: 'reply',
              },
            ],
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
    };

    await wmStore.markDelivered('t1rw', {
      turn: 191,
      statusMs: 1000,
      deliveredReply: 'previous',
      transcriptPath: `/Users/demo/.gemini/antigravity-cli/brain/${uuid}/.system_generated/logs/transcript_full.jsonl`,
      resumeMeta: {
        provider: 'agy',
        sessionId: uuid,
        cwd: '/Volumes/Dev/wt/rv-one-rule',
        model: 'gemini-4-neon-xhigh',
        permission: 'bypass',
        keep: true,
      },
    });

    const config = {
      configPath,
      readHistoryLines: 100,
      waitChunkSeconds: 5,
      maxWaitRounds: 1,
      earlyReplyCheckSeconds: 0,
      spawnPresets: {
        agy: { cmd: ['/usr/local/bin/agy', '--dangerously-skip-permissions'] },
      },
      projects: [{ roomId: 'room_loaf', roomName: 'loaf-coding', repoPath: '/Volumes/Dev/code/Eva', herdrSpaceId: 'space_1' }],
    };

    // Case 1: ID-shaped `t1rw` is stopped_by_restart and NO live terminal resumed it ->
    // respawns under valid name `creative-chief-2`, removes old `t1rw` AFTER run, updates routes.json, delivers prompt!
    await seedRoutes('t1rw');
    const events = [];
    let respawned = false;
    const fakeHcRespawn = {
      async list() {
        return [];
      },
      async get(t) {
        if (t === 't1rw' && !respawned) {
          return {
            address: 't1rw',
            state: 'finished',
            reason: 'stopped_by_restart',
            cwd: '/Volumes/Dev/wt/rv-one-rule',
          };
        }
        if (t === 'creative-chief-2' && respawned) {
          return {
            address: 't2aa',
            name: 'creative-chief-2',
            state: 'live',
            cwd: '/Volumes/Dev/wt/rv-one-rule',
            status: { app: 'antigravity', state: 'done' },
            turn: 1,
          };
        }
        throw new Error(`no terminal "${t}"`);
      },
      async run(opts) {
        events.push(['run', opts.name]);
        assert.equal(isValidHcName(opts.name), true);
        assert.equal(opts.name, 'creative-chief-2');
        respawned = true;
      },
      async rm(t) {
        events.push(['rm', t]);
      },
      async read() {
        return { text: '> are you working?\nYes, resumed cleanly!' };
      },
      async send(t, text) {
        events.push(['send', t, text]);
        return { wait: { ended: true, reason: 'done' } };
      },
    };

    const res1 = await forwardToChief({
      userText: 'are you working?',
      parsed: { workspaceId: 'ws_1', roomId: 'room_loaf', roomName: 'loaf-coding', threadRootId: 'thr_c2' },
      route: {
        target: 't1rw',
        title: 'creative-chief-2 — loaf-coding',
        mode: 'reply',
        match: { roomId: 'room_loaf', roomName: 'loaf-coding', threadRootId: 'thr_c2' },
      },
      config,
      hc: fakeHcRespawn,
      feedback: null,
      watermarkStore: wmStore,
    });
    assert.deepEqual(events.slice(0, 2), [
      ['run', 'creative-chief-2'],
      ['rm', 't1rw'],
    ]);
    assert.deepEqual(events[2], ['send', 'creative-chief-2', 'are you working?']);
    assert.match(res1.text, /Yes, resumed cleanly!/);
    const saved1 = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(saved1.routes[0].target, 'creative-chief-2');

    // Case 2: Old slot `t1rw` already gone (`no terminal "t1rw"`), while live terminal `t1tq` (`creative-chief-2`)
    // already resumed the exact same UUID -> adopts `creative-chief-2` WITHOUT calling hc.run!
    await seedRoutes('t1rw');
    let runCalled = false;
    const adoptedSends = [];
    const labeled = [];
    const fakeHcAdopt = {
      async list() {
        return [
          { address: 't1tq', name: 'creative-chief-2', agent: 'antigravity', state: 'live', status: 'done', cwd: '/Volumes/Dev/wt/rv-one-rule' },
        ];
      },
      async get(t) {
        if (t === 't1tq' || t === 'creative-chief-2') {
          return {
            address: 't1tq',
            name: 'creative-chief-2',
            state: 'live',
            cwd: '/Volumes/Dev/wt/rv-one-rule',
            argv: ['agy', '--dangerously-skip-permissions', '--resume', uuid],
            status: { app: 'antigravity', state: 'done' },
            turn: 16,
          };
        }
        throw new Error(`no terminal "${t}"`);
      },
      async setLabels(t, labels) {
        labeled.push([t, labels]);
      },
      async run() {
        runCalled = true;
      },
      async read() {
        return { text: '> are you working?\nAlready working on train 9!' };
      },
      async send(t, text) {
        adoptedSends.push([t, text]);
        return { wait: { ended: true, reason: 'done' } };
      },
    };

    const res2 = await forwardToChief({
      userText: 'are you working?',
      parsed: { workspaceId: 'ws_1', roomId: 'room_loaf', roomName: 'loaf-coding', threadRootId: 'thr_c2' },
      route: {
        target: 't1rw',
        title: 'creative-chief-2 — loaf-coding',
        mode: 'reply',
        match: { roomId: 'room_loaf', roomName: 'loaf-coding', threadRootId: 'thr_c2' },
      },
      config,
      hc: fakeHcAdopt,
      feedback: null,
      watermarkStore: wmStore,
    });
    assert.equal(runCalled, false);
    assert.deepEqual(adoptedSends, [['creative-chief-2', 'are you working?']]);
    assert.equal(labeled.length, 1);
    assert.equal(labeled[0][0], 'creative-chief-2');
    assert.match(res2.text, /Already working on train 9!/);
    const saved2 = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(saved2.routes[0].target, 'creative-chief-2');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
