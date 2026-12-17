import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseOnboardArgs,
  deriveDisplayPrefix,
  buildAutomationTemplates,
  parseWorkflowCreateOutput,
  parseExistingWorkflowIds,
  runOnboardRoom,
} from '../bin/herdr-onboard-room.mjs';

test('herdr-onboard-room: parseOnboardArgs, deriveDisplayPrefix, and output parsers work cleanly', () => {
  const opts = parseOnboardArgs([
    '--workspace-id', 'ws1111222233',
    '--room-id', 'rm4444555566',
    '--room-name', 'qcam-coding',
    '--repo-path', '/tmp/qcam',
    '--coding-chief-id', 'aa11bb22cc33',
    '--json',
  ]);
  assert.equal(opts.workspaceId, 'ws1111222233');
  assert.equal(opts.roomId, 'rm4444555566');
  assert.equal(opts.roomName, 'qcam-coding');
  assert.equal(opts.repoPath, '/tmp/qcam');
  assert.equal(opts.codingChiefId, 'aa11bb22cc33');
  assert.equal(opts.json, true);

  assert.equal(deriveDisplayPrefix('qcam-coding'), 'Qcam');
  assert.equal(deriveDisplayPrefix('moment-ideas-coding'), 'Moment Ideas');

  const parsed = parseWorkflowCreateOutput(
    'Created Automation [Qcam Chief 异步通知接收器](/workspaces/ws1111222233/rooms/rm4444555566/workflows/a1b2c3d4e5f6)\nendpointId: f6e5d4c3b2a1\nWebhook URL: https://app.kylon.io/api/webhooks/tok_secret_123'
  );
  assert.equal(parsed.id, 'a1b2c3d4e5f6');
  assert.equal(parsed.endpointId, 'f6e5d4c3b2a1');
  assert.equal(parsed.url, 'https://app.kylon.io/api/webhooks/tok_secret_123');

  const tpls = buildAutomationTemplates({
    roomName: 'qcam-coding',
    roomId: 'rm4444555566',
    codingChiefId: 'aa11bb22cc33',
    notifyUserId: 'user_demo123',
  });
  assert.equal(tpls.notify.name, 'Qcam Chief 异步通知接收器');
  assert.equal(tpls.rich.name, 'Qcam Chief 富媒体异步投递器');
  assert.equal(tpls.spawn.name, 'Qcam Chief 会话开线接收器');
  assert.equal(tpls.spawn.activateOutput, 'aa11bb22cc33');

  const existing = parseExistingWorkflowIds(
    '- [Qcam Chief 异步通知接收器](/workspaces/ws1111222233/rooms/rm4444555566/workflows/111122223333) id=111122223333',
    [tpls.notify.name, tpls.rich.name, tpls.spawn.name]
  );
  assert.deepEqual(existing, [{ id: '111122223333', name: 'Qcam Chief 异步通知接收器' }]);
});

test('herdr-onboard-room: happy path creates Space, saves 3 webhook URLs BEFORE transfer, transfers, promotes richUrl, updates routes, and reloads watchd', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-onboard-happy-'));
  try {
    const repoDir = join(dir, 'qcam');
    await mkdir(repoDir, { recursive: true });
    const routesPath = join(dir, 'routes.json');
    const webhooksPath = join(dir, 'webhooks.json');

    await writeFile(
      routesPath,
      JSON.stringify({
        kylonBin: 'mock-kylon',
        herdrAppBin: 'mock-herdr-app',
        allowedUserIds: ['user_demo123'],
        projects: [{ roomId: 'existing0001', roomName: 'existing-coding', repoPath: '/tmp/other' }],
        routes: [{ id: 'r1', target: 'chief-a', match: { roomId: 'existing0001', threadRootId: 'th1' } }],
      }, null, 2),
      'utf8'
    );
    await writeFile(
      webhooksPath,
      JSON.stringify({ 'existing-coding': { roomId: 'existing0001', url: 'https://example.test/old' } }, null, 2),
      'utf8'
    );

    const calls = [];
    let webhooksExistedAtFirstTransfer = false;
    let richUrlEmptyAtFirstTransfer = false;
    let createSeq = 0;
    const fakeIds = ['aaaa11112222', 'bbbb33334444', 'cccc55556666'];

    const execFn = async (bin, args) => {
      calls.push({ bin, args });
      if (bin === 'mock-herdr-app' && args[0] === 'ls') {
        return { ok: true, code: 0, stdout: JSON.stringify({ spaces: [] }), stderr: '' };
      }
      if (bin === 'mock-herdr-app' && args[0] === 'do' && args[1] === 'space.new') {
        return { ok: true, code: 0, stdout: JSON.stringify({ space: 'sp_qcam_new_01' }), stderr: '' };
      }
      if (bin === 'mock-kylon' && args[1] === 'workflow' && args[2] === 'list') {
        return { ok: true, code: 0, stdout: 'No Automations found.', stderr: '' };
      }
      if (bin === 'mock-kylon' && args[1] === 'workflow' && args[2] === 'create') {
        const id = fakeIds[createSeq++];
        return {
          ok: true,
          code: 0,
          stdout: `Created /workflows/${id}\nendpointId: ep${id.slice(0, 10)}\nURL: https://app.kylon.io/api/webhooks/tok_${id}`,
          stderr: '',
        };
      }
      if (bin === 'mock-kylon' && args[1] === 'workflow' && args[2] === 'transfer') {
        if (args[3] === fakeIds[0]) {
          // Verify webhooks.json was ALREADY persisted before ANY transfer was attempted!
          const snapshot = JSON.parse(await readFile(webhooksPath, 'utf8'));
          webhooksExistedAtFirstTransfer = Boolean(
            snapshot['qcam-coding']?.url &&
            snapshot['qcam-coding']?.spawnUrl &&
            snapshot['qcam-coding']?._pendingRichUrl
          );
          richUrlEmptyAtFirstTransfer = snapshot['qcam-coding']?.richUrl === '';
        }
        return { ok: true, code: 0, stdout: 'Transferred', stderr: '' };
      }
      if (bin === 'mock-kylon' && args[1] === 'room' && args[2] === 'update') {
        return { ok: true, code: 0, stdout: 'Updated 1 of 1 Rooms.', stderr: '' };
      }
      if (bin === 'launchctl') {
        return { ok: true, code: 0, stdout: '', stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: `Unexpected call: ${bin} ${args.join(' ')}` };
    };

    const summary = await runOnboardRoom(
      parseOnboardArgs([
        '--workspace-id', 'ws1111222233',
        '--room-id', 'rm4444555566',
        '--room-name', 'qcam-coding',
        '--repo-path', repoDir,
        '--coding-chief-id', 'aa11bb22cc33',
        '--kylon-bin', 'mock-kylon',
        '--routes-path', routesPath,
        '--webhooks-path', webhooksPath,
        '--json',
      ]),
      { execFn, platform: 'darwin', uid: 501 }
    );

    assert.equal(webhooksExistedAtFirstTransfer, true);
    assert.equal(richUrlEmptyAtFirstTransfer, true);
    assert.equal(summary.herdrSpaceId, 'sp_qcam_new_01');
    assert.equal(summary.herdrSpaceAction, 'created');
    assert.equal(summary.webhooks.action, 'created_saved_and_transferred');
    assert.equal(summary.webhooks.richPromoted, true);
    assert.equal(summary.routesUpdated, true);
    assert.equal(summary.mainAgentUpdated, true);
    assert.equal(summary.watcherReloaded, true);
    // Secret webhook URLs must NEVER appear in the summary output
    assert.doesNotMatch(JSON.stringify(summary), /tok_aaaa|tok_bbbb|tok_cccc/);

    // Verify final webhooks.json has all 3 live URLs, no _pendingRichUrl, mode 0600, and preserves existing room
    const finalWh = JSON.parse(await readFile(webhooksPath, 'utf8'));
    assert.equal(finalWh['existing-coding'].url, 'https://example.test/old');
    assert.equal(finalWh['qcam-coding'].url, 'https://app.kylon.io/api/webhooks/tok_aaaa11112222');
    assert.equal(finalWh['qcam-coding'].richUrl, 'https://app.kylon.io/api/webhooks/tok_bbbb33334444');
    assert.equal(finalWh['qcam-coding'].spawnUrl, 'https://app.kylon.io/api/webhooks/tok_cccc55556666');
    assert.equal(finalWh['qcam-coding']._pendingRichUrl, undefined);
    const whStat = await stat(webhooksPath);
    assert.equal(whStat.mode & 0o777, 0o600);

    // Verify routes.json preserved existing projects & routes and added qcam-coding
    const finalRoutes = JSON.parse(await readFile(routesPath, 'utf8'));
    assert.equal(finalRoutes.projects.length, 2);
    assert.equal(finalRoutes.routes.length, 1);
    const qcamProj = finalRoutes.projects.find((p) => p.roomId === 'rm4444555566');
    assert.equal(qcamProj.repoPath, repoDir);
    assert.equal(qcamProj.herdrSpaceId, 'sp_qcam_new_01');
    assert.equal(qcamProj.autoAttachNamedSessions, false);
    assert.equal(qcamProj.promptAttachNewSessions, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('herdr-onboard-room: preserves all 3 webhook URLs safely even when transfer returns 403 and reuses existing Herdr Space', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-onboard-403-'));
  try {
    const repoDir = join(dir, 'qcam');
    await mkdir(repoDir, { recursive: true });
    const routesPath = join(dir, 'routes.json');
    const webhooksPath = join(dir, 'webhooks.json');

    await writeFile(routesPath, JSON.stringify({ kylonBin: 'mock-kylon', herdrAppBin: 'mock-herdr-app', projects: [] }), 'utf8');

    let createSeq = 0;
    const fakeIds = ['1111aaaa2222', '3333bbbb4444', '5555cccc6666'];
    const execFn = async (bin, args) => {
      if (bin === 'mock-herdr-app' && args[0] === 'ls') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ spaces: [{ id: 'sp_existing_qcam', folder: repoDir, name: 'Qcam' }] }),
          stderr: '',
        };
      }
      if (bin === 'mock-kylon' && args[1] === 'workflow' && args[2] === 'list') {
        return { ok: true, code: 0, stdout: 'No Automations found.', stderr: '' };
      }
      if (bin === 'mock-kylon' && args[1] === 'workflow' && args[2] === 'create') {
        const id = fakeIds[createSeq++];
        return { ok: true, code: 0, stdout: `/workflows/${id}\nhttps://app.kylon.io/api/webhooks/tok_${id}`, stderr: '' };
      }
      if (bin === 'mock-kylon' && args[1] === 'workflow' && args[2] === 'transfer') {
        return { ok: false, code: 12, stdout: '', stderr: '403: Automation transfer requires a delegated Human in this Room' };
      }
      if (bin === 'mock-kylon' && args[1] === 'room' && args[2] === 'update') {
        return { ok: true, code: 0, stdout: 'Updated', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    };

    const summary = await runOnboardRoom(
      parseOnboardArgs([
        '--workspace-id', 'ws1111222233',
        '--room-id', 'rm4444555566',
        '--room-name', 'qcam-coding',
        '--repo-path', repoDir,
        '--coding-chief-id', 'aa11bb22cc33',
        '--kylon-bin', 'mock-kylon',
        '--routes-path', routesPath,
        '--webhooks-path', webhooksPath,
        '--no-reload',
      ]),
      { execFn }
    );

    assert.equal(summary.herdrSpaceId, 'sp_existing_qcam');
    assert.equal(summary.herdrSpaceAction, 'reused');
    assert.equal(summary.webhooks.savedToWebhooksJson, true);
    assert.equal(summary.webhooks.richPromoted, false);
    assert.equal(summary.webhooks.warnings.length, 3);

    // All 3 URLs MUST still be safely persisted, with richUrl staged in _pendingRichUrl (not prematurely active)
    const wh = JSON.parse(await readFile(webhooksPath, 'utf8'));
    assert.equal(wh['qcam-coding'].url, 'https://app.kylon.io/api/webhooks/tok_1111aaaa2222');
    assert.equal(wh['qcam-coding'].spawnUrl, 'https://app.kylon.io/api/webhooks/tok_5555cccc6666');
    assert.equal(wh['qcam-coding'].richUrl, '');
    assert.equal(wh['qcam-coding']._pendingRichUrl, 'https://app.kylon.io/api/webhooks/tok_3333bbbb4444');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
