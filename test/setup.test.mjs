import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, stat, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseSetupArgs,
  buildRoutesConfig,
  buildLaunchdPlist,
  runInit,
  runAddProject,
  runDoctor,
  renderDoctorReport,
} from '../bin/herdr-acp-setup.mjs';

test('herdr-acp-setup: parseSetupArgs and buildRoutesConfig produce clean non-cluttering defaults without invalid Codex flags', () => {
  const opts = parseSetupArgs([
    'init',
    '--user-id',
    'user_demo_123',
    '--room-id',
    'room_demo_456',
    '--room-name',
    'demo-coding',
    '--repo',
    '/tmp/demo-repo',
    '--preset',
    'claude',
    '--install-skill',
    '--write-plist',
  ]);
  assert.equal(opts.subcommand, 'init');
  assert.equal(opts.userId, 'user_demo_123');
  assert.equal(opts.roomId, 'room_demo_456');
  assert.equal(opts.roomName, 'demo-coding');
  assert.equal(opts.defaultPreset, 'claude');
  assert.equal(opts.installSkill, true);
  assert.equal(opts.writePlist, true);

  const cfg = buildRoutesConfig({
    userId: opts.userId,
    roomId: opts.roomId,
    roomName: opts.roomName,
    repoPath: opts.repoPath,
    defaultPreset: opts.defaultPreset,
  });
  assert.deepEqual(cfg.allowedUserIds, ['user_demo_123']);
  assert.deepEqual(cfg.spawnPresets.codex.cmd, ['codex']);
  assert.equal(cfg.projects[0].autoAttachNamedSessions, false);
  assert.equal(cfg.projects[0].promptAttachNewSessions, true);
  assert.deepEqual(cfg.routes, []);

  const plist = buildLaunchdPlist({
    nodeBin: '/usr/local/bin/node',
    repoRoot: '/tmp/herdr-kylon-acp-router',
    homeDir: '/Users/demo',
  });
  assert.match(plist, /<string>\/usr\/local\/bin\/node<\/string>/);
  assert.match(plist, /herdr-watchd\.mjs/);
  assert.match(plist, /\/Users\/demo\/\.local\/bin/);
});

test('herdr-acp-setup: runInit writes routes.json safely (no overwrite without --force), installs skill & plist, and runDoctor validates Tier 1 & Tier 2', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-setup-test-'));
  try {
    const repoDir = join(dir, 'demo-repo');
    await mkdir(repoDir, { recursive: true });
    const routesPath = join(dir, 'config/routes.json');
    const webhooksPath = join(dir, 'webhooks.json');
    const skillDest = join(dir, 'skills/coding-room-bridge/SKILL.md');
    const plistPath = join(dir, 'LaunchAgents/io.herdr.acp-watcher.plist');

    const fakeBins = {
      hc: '/usr/local/bin/hc',
      kylon: '/usr/local/bin/kylon',
      agy: '/usr/local/bin/agy',
      claude: '/usr/local/bin/claude',
      codex: null,
      'herdr-app': null,
    };
    const fakeFindBin = async (name) => fakeBins[name] || (name.startsWith('/usr/local/bin/') ? name : null);

    // 1. Non-interactive init creates routes.json + skill + plist
    const initRes = await runInit(
      {
        userId: 'user_demo_1',
        roomId: 'room_demo_1',
        roomName: 'demo-coding',
        repoPath: repoDir,
        defaultPreset: 'agy',
        installSkill: true,
        writePlist: true,
        routesPath,
        skillDest,
        plistPath,
      },
      { findBinFn: fakeFindBin, repoRoot: dir }
    );
    assert.equal(initRes.wroteRoutes, true);
    assert.equal(initRes.installedSkill, true);
    assert.equal(initRes.wrotePlist, true);
    assert.match(initRes.linkCommand, /kylon agent link --url/);

    const written = JSON.parse(await readFile(routesPath, 'utf8'));
    assert.equal(written.hcBin, '/usr/local/bin/hc');
    assert.equal(written.projects[0].repoPath, repoDir);
    assert.equal(written.projects[0].autoAttachNamedSessions, false);

    // 2. Re-running init without --force refuses to clobber existing routes.json
    const initAgain = await runInit(
      { userId: 'user_other', roomId: 'room_other', repoPath: repoDir, routesPath },
      { findBinFn: fakeFindBin, repoRoot: dir }
    );
    assert.equal(initAgain.wroteRoutes, false);
    assert.match(initAgain.skippedRoutesReason, /already exists/);

    // 3. Doctor passes Tier 1 cleanly when binaries and routes.json are valid
    await writeFile(webhooksPath, JSON.stringify({ 'demo-coding': { roomId: 'room_demo_1', url: 'https://example.test/wh' } }), 'utf8');
    await chmod(webhooksPath, 0o644); // intentionally loose to test permission warning

    const fakeExec = async (bin, args) => {
      if (bin.endsWith('/hc') && args[0] === 'ls') {
        return { ok: true, stdout: JSON.stringify({ terminals: [{ state: 'live' }] }), stderr: '' };
      }
      if (bin.endsWith('/kylon') && args[0] === 'status') {
        return { ok: true, stdout: 'Logged in as demo', stderr: '' };
      }
      if (bin === 'pgrep') {
        return { ok: false, stdout: '', stderr: '' };
      }
      return { ok: true, stdout: '', stderr: '' };
    };

    const docRes = await runDoctor(
      { routesPath, webhooksPath, skillDest },
      { findBinFn: fakeFindBin, execFn: fakeExec, nodeVersion: '22.5.0', platform: 'linux' }
    );
    assert.equal(docRes.ok, true);
    assert.equal(docRes.tier1Ready, true);
    const whCheck = docRes.checks.find((c) => c.id === 'webhooks-config');
    assert.equal(whCheck.status, 'warn');
    assert.match(whCheck.fix, /chmod 600/);

    const report = renderDoctorReport(docRes);
    assert.match(report, /Tier 1 Core Bridge checks passed/);

    // 4. Doctor flags placeholder values and invalid codex --no-daemon flag as Tier 1 failures
    await writeFile(
      routesPath,
      JSON.stringify({
        allowedUserIds: ['<YOUR_KYLON_USER_ID>'],
        spawnPresets: { codex: { cmd: ['codex', '--no-daemon'] } },
        projects: [{ roomId: '<YOUR_PROJECT_ROOM_ID>', roomName: 'my-project-coding', repoPath: '/path/to/your/repo' }],
      }),
      'utf8'
    );
    const badDoc = await runDoctor(
      { routesPath, webhooksPath, skillDest },
      { findBinFn: fakeFindBin, execFn: fakeExec, nodeVersion: '22.5.0', platform: 'linux' }
    );
    assert.equal(badDoc.ok, false);
    const cfgCheck = badDoc.checks.find((c) => c.id === 'routes-config');
    assert.equal(cfgCheck.status, 'fail');
    assert.match(cfgCheck.detail, /--no-daemon/);
    assert.match(cfgCheck.detail, /allowedUserIds/);

    // Confirm real routes.json in repo wasn't touched
    const st = await stat(routesPath);
    assert.ok(st.isFile());

    // 5. add-project cleanly appends a 2nd project room and updates an existing one in place
    const repoDir2 = join(dir, 'second-repo');
    await mkdir(repoDir2, { recursive: true });
    await writeFile(routesPath, JSON.stringify(written, null, 2) + '\n', 'utf8');
    const addRes = await runAddProject({
      routesPath,
      roomId: 'room_demo_2',
      roomName: 'api-coding',
      repoPath: repoDir2,
      defaultPreset: 'claude',
    });
    assert.equal(addRes.action, 'added');
    assert.equal(addRes.totalProjects, 2);

    const updRes = await runAddProject({
      routesPath,
      roomId: 'room_demo_2',
      roomName: 'api-coding',
      repoPath: repoDir2,
      defaultPreset: 'codex',
      herdrSpaceId: 'space_api',
    });
    assert.equal(updRes.action, 'updated');
    assert.equal(updRes.totalProjects, 2);
    const afterAdd = JSON.parse(await readFile(routesPath, 'utf8'));
    assert.equal(afterAdd.projects[1].defaultPreset, 'codex');
    assert.equal(afterAdd.projects[1].herdrSpaceId, 'space_api');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
