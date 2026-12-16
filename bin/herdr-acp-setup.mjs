#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { access, chmod, copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const DEFAULT_ROUTES_PATH = resolve(REPO_ROOT, 'config/routes.json');
const DEFAULT_SKILL_SRC = resolve(REPO_ROOT, 'templates/coding-room-bridge/SKILL.md');
const DEFAULT_SKILL_DEST = resolve(homedir(), '.agents/skills/coding-room-bridge/SKILL.md');
const DEFAULT_WEBHOOKS_PATH = resolve(homedir(), '.config/herdr-acp-router/webhooks.json');
const DEFAULT_PLIST_PATH = resolve(homedir(), 'Library/LaunchAgents/io.herdr.acp-watcher.plist');

function execAsync(bin, args = [], { timeout = 8000 } = {}) {
  return new Promise((resolvePromise) => {
    execFile(bin, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolvePromise({
        ok: !err,
        code: err?.code ?? 0,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
      });
    });
  });
}

async function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    await access(filePath);
    const st = await stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

export async function findBinary(name, { extraPaths = [], execFn = execAsync } = {}) {
  if (!name) return null;
  if (name.includes('/')) {
    return (await isExecutable(name)) ? name : null;
  }
  const home = homedir();
  const candidates = [
    ...extraPaths,
    join(home, '.local/bin', name),
    join(home, '.kylon/bin', name),
    join('/opt/homebrew/bin', name),
    join('/usr/local/bin', name),
  ];
  const whichRes = await execFn('which', [name], { timeout: 3000 });
  if (whichRes.ok && whichRes.stdout) {
    const firstLine = whichRes.stdout.split('\n')[0].trim();
    if (firstLine && (await isExecutable(firstLine))) return firstLine;
  }
  for (const cand of candidates) {
    if (await isExecutable(cand)) return cand;
  }
  return null;
}

export function isPlaceholderValue(val) {
  const s = String(val || '').trim();
  if (!s) return true;
  return (
    /^<[^>]+>$/.test(s) ||
    s.includes('<YOUR_') ||
    s === '/path/to/your/repo' ||
    s === 'my-project-coding'
  );
}

export function parseSetupArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const subcommand = args[0] && !args[0].startsWith('-') ? args[0] : 'help';
  const opts = {
    subcommand,
    json: false,
    force: false,
    yes: false,
    installSkill: false,
    writePlist: false,
    userId: '',
    roomId: '',
    roomName: '',
    repoPath: '',
    defaultPreset: '',
    herdrSpaceId: '',
    agentMention: '@Coding Chief',
    routesPath: process.env.HERDR_ACP_CONFIG || DEFAULT_ROUTES_PATH,
    webhooksPath: process.env.HERDR_WEBHOOKS_CONFIG || DEFAULT_WEBHOOKS_PATH,
    skillDest: DEFAULT_SKILL_DEST,
    plistPath: DEFAULT_PLIST_PATH,
    help: false,
  };

  for (let i = subcommand === 'help' ? 0 : 1; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') opts.json = true;
    else if (a === '--force' || a === '-f') opts.force = true;
    else if (a === '--yes' || a === '-y') opts.yes = true;
    else if (a === '--install-skill') opts.installSkill = true;
    else if (a === '--write-plist') opts.writePlist = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--user-id' && args[i + 1]) opts.userId = args[++i];
    else if (a === '--room-id' && args[i + 1]) opts.roomId = args[++i];
    else if (a === '--room-name' && args[i + 1]) opts.roomName = args[++i];
    else if (a === '--repo' && args[i + 1]) opts.repoPath = args[++i];
    else if (a === '--preset' && args[i + 1]) opts.defaultPreset = args[++i];
    else if (a === '--herdr-space' && args[i + 1]) opts.herdrSpaceId = args[++i];
    else if (a === '--agent-mention' && args[i + 1]) opts.agentMention = args[++i];
    else if (a === '--routes' && args[i + 1]) opts.routesPath = resolve(args[++i]);
    else if (a === '--webhooks' && args[i + 1]) opts.webhooksPath = resolve(args[++i]);
    else if (a === '--skill-dest' && args[i + 1]) opts.skillDest = resolve(args[++i]);
    else if (a === '--plist' && args[i + 1]) opts.plistPath = resolve(args[++i]);
  }

  return opts;
}

export function buildRoutesConfig({
  hcBin = 'hc',
  kylonBin = 'kylon',
  herdrAppBin = 'herdr-app',
  agyBin = 'agy',
  claudeBin = 'claude',
  codexBin = 'codex',
  userId = '<YOUR_KYLON_USER_ID>',
  roomId = '<YOUR_PROJECT_ROOM_ID>',
  roomName = 'my-project-coding',
  repoPath = '/path/to/your/repo',
  defaultPreset = 'agy',
  herdrSpaceId = '',
  agentMention = '@Coding Chief',
} = {}) {
  const normalizedPreset = ['agy', 'claude', 'codex'].includes(defaultPreset) ? defaultPreset : 'agy';
  const stripMentions = agentMention ? [agentMention] : ['@Coding Chief'];
  return {
    hcBin: hcBin || 'hc',
    kylonBin: kylonBin || 'kylon',
    herdrAppBin: herdrAppBin || 'herdr-app',
    defaultMode: 'reply',
    waitChunkSeconds: 90,
    maxWaitRounds: 6,
    earlyReplyCheckSeconds: 5,
    readHistoryLines: 200,
    statusReactions: true,
    tagReplies: true,
    queuePollIntervalMs: 2500,
    icons: {
      working: 'eyes',
      queued: 'alarm',
      done: 'white_check',
      interrupting: 'fire',
    },
    stripMentions,
    allowedUserIds: [userId || '<YOUR_KYLON_USER_ID>'],
    spawnPresets: {
      agy: {
        label: 'Antigravity (agy)',
        cmd: [agyBin || 'agy', '--dangerously-skip-permissions'],
        taskFlag: '-i',
      },
      claude: {
        label: 'Claude Code',
        cmd: [claudeBin || 'claude', '--dangerously-skip-permissions'],
        taskPositional: true,
      },
      codex: {
        label: 'Codex',
        cmd: [codexBin || 'codex'],
        taskPositional: true,
      },
    },
    projects: [
      {
        roomId: roomId || '<YOUR_PROJECT_ROOM_ID>',
        roomName: roomName || 'my-project-coding',
        repoPath: repoPath || '/path/to/your/repo',
        defaultPreset: normalizedPreset,
        herdrSpaceId: herdrSpaceId || '',
        autoAttachNamedSessions: false,
        promptAttachNewSessions: true,
        description: `${roomName || 'Project'} coding lobby`,
      },
    ],
    routes: [],
    fallbackTarget: null,
  };
}

export function buildLaunchdPlist({
  nodeBin = process.execPath,
  repoRoot = REPO_ROOT,
  homeDir = homedir(),
} = {}) {
  const pathEnv = [
    join(homeDir, '.local/bin'),
    join(homeDir, '.kylon/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].join(':');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>io.herdr.acp-watcher</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${nodeBin}</string>`,
    `    <string>${join(repoRoot, 'bin/herdr-watchd.mjs')}</string>`,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${repoRoot}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${pathEnv}</string>`,
    '    <key>HOME</key>',
    `    <string>${homeDir}</string>`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${join(repoRoot, 'logs/watchd.stdout.log')}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${join(repoRoot, 'logs/watchd.stderr.log')}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export async function runDoctor(
  opts = {},
  {
    findBinFn = findBinary,
    execFn = execAsync,
    nodeVersion = process.versions.node,
    platform = process.platform,
  } = {}
) {
  const routesPath = opts.routesPath || DEFAULT_ROUTES_PATH;
  const webhooksPath = opts.webhooksPath || DEFAULT_WEBHOOKS_PATH;
  const skillDest = opts.skillDest || DEFAULT_SKILL_DEST;

  const checks = [];
  const add = (tier, id, status, detail, fix = '') => {
    checks.push({ tier, id, status, detail, ...(fix ? { fix } : {}) });
  };

  // 1. Node version
  const major = Number(String(nodeVersion || '0').split('.')[0]);
  if (major >= 20) {
    add('tier1', 'node', 'pass', `Node.js v${nodeVersion}`);
  } else {
    add('tier1', 'node', 'fail', `Node.js v${nodeVersion} (< 20)`, 'Install Node.js 20+ (e.g. brew install node)');
  }

  // 2. Load routes.json if present (so we check configured binary paths too)
  let routesCfg = null;
  let routesReadError = '';
  try {
    const raw = await readFile(routesPath, 'utf8');
    routesCfg = JSON.parse(raw);
  } catch (err) {
    routesReadError = err?.code === 'ENOENT' ? 'not_found' : err.message;
  }

  // 3. herdr-core (hc)
  const hcBin = await findBinFn(routesCfg?.hcBin || 'hc');
  if (hcBin) {
    const ls = await execFn(hcBin, ['ls', '--json'], { timeout: 5000 });
    if (ls.ok) {
      let liveCount = 0;
      try {
        const parsed = JSON.parse(ls.stdout || '{}');
        liveCount = Array.isArray(parsed.terminals)
          ? parsed.terminals.filter((t) => t?.state === 'live').length
          : 0;
      } catch {
        liveCount = 0;
      }
      add('tier1', 'herdr-core', 'pass', `${hcBin} (${liveCount} live terminal(s))`);
    } else {
      add(
        'tier1',
        'herdr-core',
        'warn',
        `Found ${hcBin}, but \`hc ls\` returned an error: ${ls.stderr || ls.stdout || 'unknown'}`,
        'Run `hc ls` in your terminal to verify herdr-core daemon health.'
      );
    }
  } else {
    add(
      'tier1',
      'herdr-core',
      'fail',
      'herdr-core (`hc`) not found on PATH',
      'Install herdr-core: curl -fsSL https://releases.herdr.dev/core/install.sh | sh'
    );
  }

  // 4. kylon CLI
  const kylonBin = await findBinFn(routesCfg?.kylonBin || 'kylon');
  if (kylonBin) {
    const st = await execFn(kylonBin, ['status'], { timeout: 5000 });
    if (st.ok && !/not logged in|unauthenticated/i.test(`${st.stdout} ${st.stderr}`)) {
      add('tier1', 'kylon-cli', 'pass', `${kylonBin} (authenticated)`);
    } else {
      add(
        'tier1',
        'kylon-cli',
        'warn',
        `Found ${kylonBin}, but authentication could not be confirmed`,
        'Run `kylon login` and verify with `kylon status`.'
      );
    }
  } else {
    add(
      'tier1',
      'kylon-cli',
      'fail',
      'Kylon CLI (`kylon`) not found on PATH',
      'Install Kylon CLI: curl -fsSL https://api.kylon.io/install.sh | sh && kylon login'
    );
  }

  // 5. Local coding CLI agents
  const agyBin = await findBinFn(routesCfg?.spawnPresets?.agy?.cmd?.[0] || 'agy');
  const claudeBin = await findBinFn(routesCfg?.spawnPresets?.claude?.cmd?.[0] || 'claude');
  const codexBin = await findBinFn(routesCfg?.spawnPresets?.codex?.cmd?.[0] || 'codex');
  const detectedAgents = [
    agyBin ? `agy (${agyBin})` : null,
    claudeBin ? `claude (${claudeBin})` : null,
    codexBin ? `codex (${codexBin})` : null,
  ].filter(Boolean);

  if (detectedAgents.length > 0) {
    add('tier1', 'coding-clis', 'pass', detectedAgents.join(', '));
  } else {
    add(
      'tier1',
      'coding-clis',
      'fail',
      'None of agy / claude / codex found on PATH',
      'Install at least one supported CLI agent (Claude Code, Antigravity CLI, or Codex CLI).'
    );
  }

  // 6. routes.json validation
  if (!routesCfg) {
    add(
      'tier1',
      'routes-config',
      'fail',
      routesReadError === 'not_found'
        ? `Missing ${routesPath}`
        : `Invalid JSON in ${routesPath}: ${routesReadError}`,
      'Run `npm run init` to generate config/routes.json.'
    );
  } else {
    const issues = [];
    const allow = Array.isArray(routesCfg.allowedUserIds) ? routesCfg.allowedUserIds : [];
    if (allow.length === 0 || allow.some((id) => isPlaceholderValue(id))) {
      issues.push('allowedUserIds contains empty or placeholder value');
    }
    const projects = Array.isArray(routesCfg.projects) ? routesCfg.projects : [];
    if (projects.length === 0) {
      issues.push('projects[] is empty');
    } else {
      for (const p of projects) {
        if (isPlaceholderValue(p?.roomId)) {
          issues.push(`project "${p?.roomName || '?'}" has placeholder roomId`);
        }
        if (isPlaceholderValue(p?.repoPath)) {
          issues.push(`project "${p?.roomName || '?'}" has placeholder repoPath`);
        } else {
          try {
            const st = await stat(p.repoPath);
            if (!st.isDirectory()) issues.push(`repoPath is not a directory: ${p.repoPath}`);
          } catch {
            issues.push(`repoPath does not exist: ${p.repoPath}`);
          }
        }
      }
    }
    if (Array.isArray(routesCfg.spawnPresets?.codex?.cmd) && routesCfg.spawnPresets.codex.cmd.includes('--no-daemon')) {
      issues.push('spawnPresets.codex.cmd contains unsupported flag "--no-daemon"');
    }
    if (issues.length === 0) {
      add(
        'tier1',
        'routes-config',
        'pass',
        `${routesPath} (${projects.length} project(s), ${allow.length} allowed user(s))`
      );
    } else {
      add(
        'tier1',
        'routes-config',
        'fail',
        `${routesPath}: ${issues.join('; ')}`,
        'Fix config/routes.json or re-run `npm run init -- --force`.'
      );
    }
  }

  // Tier 2 (Optional) checks
  const herdrAppBin = await findBinFn(routesCfg?.herdrAppBin || 'herdr-app');
  add(
    'tier2',
    'herdr-app',
    herdrAppBin ? 'pass' : 'info',
    herdrAppBin ? `${herdrAppBin} (optional desktop/mobile tab placement enabled)` : 'not installed (optional; hc CLI alone is sufficient)'
  );

  try {
    await access(skillDest);
    add('tier2', 'bridge-skill', 'pass', `Installed at ${skillDest}`);
  } catch {
    add(
      'tier2',
      'bridge-skill',
      'info',
      `Not installed at ${skillDest} (optional, enables KYLON_ATTACH / KYLON_HTML / KYLON_CARD conventions)`,
      `mkdir -p "$(dirname "${skillDest}")" && cp templates/coding-room-bridge/SKILL.md "${skillDest}"`
    );
  }

  try {
    const st = await stat(webhooksPath);
    const mode = st.mode & 0o777;
    if (mode !== 0o600) {
      add(
        'tier2',
        'webhooks-config',
        'warn',
        `${webhooksPath} has permissions 0${mode.toString(8)} (recommended 0600)`,
        `chmod 600 "${webhooksPath}"`
      );
    } else {
      add('tier2', 'webhooks-config', 'pass', `${webhooksPath} (mode 0600)`);
    }
  } catch {
    add(
      'tier2',
      'webhooks-config',
      'info',
      `Not configured at ${webhooksPath} (optional; only needed for Tier 2 proactive push / webhooks)`,
      `mkdir -p ~/.config/herdr-acp-router && cp config/webhooks.example.json "${webhooksPath}" && chmod 600 "${webhooksPath}"`
    );
  }

  if (platform === 'darwin') {
    const uidRes = await execFn('id', ['-u'], { timeout: 2000 });
    const uid = uidRes.stdout.trim();
    const lc = uid ? await execFn('launchctl', ['print', `gui/${uid}/io.herdr.acp-watcher`], { timeout: 3000 }) : { ok: false };
    if (lc.ok && /state = running/i.test(lc.stdout)) {
      add('tier2', 'herdr-watchd', 'pass', 'Running via launchd (io.herdr.acp-watcher)');
    } else {
      add(
        'tier2',
        'herdr-watchd',
        'info',
        'Not running via launchd (optional; needed for background completion push & blocked-dialog alerts)',
        'Run `npm run watch` in a background terminal or generate launchd plist with `npm run init -- --write-plist`.'
      );
    }
  } else {
    const pg = await execFn('pgrep', ['-f', 'herdr-watchd.mjs'], { timeout: 2000 });
    add(
      'tier2',
      'herdr-watchd',
      pg.ok ? 'pass' : 'info',
      pg.ok ? `Running (pid ${pg.stdout.split('\n')[0]})` : 'Not running (optional; run `npm run watch` or configure systemd --user)'
    );
  }

  const tier1Failed = checks.filter((c) => c.tier === 'tier1' && c.status === 'fail');
  return {
    ok: tier1Failed.length === 0,
    tier1Ready: tier1Failed.length === 0,
    detected: {
      nodeBin: process.execPath,
      hcBin,
      kylonBin,
      herdrAppBin,
      agyBin,
      claudeBin,
      codexBin,
    },
    checks,
  };
}

export function renderDoctorReport(result) {
  const icon = { pass: '[OK]  ', warn: '[WARN]', fail: '[FAIL]', info: '[INFO]' };
  const lines = ['herdr-kylon-acp-router doctor', ''];

  lines.push('Tier 1 — Core Bridge (Required):');
  for (const c of result.checks.filter((x) => x.tier === 'tier1')) {
    lines.push(`  ${icon[c.status] || '[INFO]'} ${c.id}: ${c.detail}`);
    if (c.fix) lines.push(`         -> ${c.fix}`);
  }

  lines.push('');
  lines.push('Tier 2 — Background Push & Extras (Optional):');
  for (const c of result.checks.filter((x) => x.tier === 'tier2')) {
    lines.push(`  ${icon[c.status] || '[INFO]'} ${c.id}: ${c.detail}`);
    if (c.fix) lines.push(`         -> ${c.fix}`);
  }

  lines.push('');
  lines.push(
    result.tier1Ready
      ? 'Summary: Tier 1 Core Bridge checks passed.'
      : 'Summary: Fix the [FAIL] items above before linking to Kylon.'
  );
  return lines.join('\n');
}

export async function runInit(
  opts = {},
  {
    findBinFn = findBinary,
    promptFn = null,
    repoRoot = REPO_ROOT,
  } = {}
) {
  const routesPath = opts.routesPath || DEFAULT_ROUTES_PATH;
  const skillDest = opts.skillDest || DEFAULT_SKILL_DEST;
  const plistPath = opts.plistPath || DEFAULT_PLIST_PATH;

  const [hcBin, kylonBin, herdrAppBin, agyBin, claudeBin, codexBin] = await Promise.all([
    findBinFn('hc'),
    findBinFn('kylon'),
    findBinFn('herdr-app'),
    findBinFn('agy'),
    findBinFn('claude'),
    findBinFn('codex'),
  ]);

  const detectedDefaultPreset = agyBin ? 'agy' : claudeBin ? 'claude' : codexBin ? 'codex' : 'agy';
  let userId = opts.userId || '';
  let roomId = opts.roomId || '';
  let roomName = opts.roomName || '';
  let repoPath = opts.repoPath || '';
  let defaultPreset = opts.defaultPreset || detectedDefaultPreset;
  let herdrSpaceId = opts.herdrSpaceId || '';
  let agentMention = opts.agentMention || '@Coding Chief';
  let installSkill = Boolean(opts.installSkill);
  let writePlist = Boolean(opts.writePlist);

  const hasNonInteractiveArgs = Boolean(userId || roomId || repoPath || opts.yes);
  if (!hasNonInteractiveArgs && (promptFn || (process.stdin.isTTY && process.stdout.isTTY))) {
    const rl = promptFn ? null : createInterface({ input: process.stdin, output: process.stdout });
    const ask = async (label, fallback = '') => {
      const suffix = fallback ? ` [${fallback}]` : '';
      const raw = promptFn ? await promptFn(`${label}${suffix}: `) : await rl.question(`${label}${suffix}: `);
      return String(raw || '').trim() || fallback;
    };
    try {
      userId = await ask('Your Kylon user ID (e.g. user_xxx, from `kylon status` or member list)', userId || '<YOUR_KYLON_USER_ID>');
      roomId = await ask('Project Kylon Room ID (from Kylon room URL or `kylon workspace room list`)', roomId || '<YOUR_PROJECT_ROOM_ID>');
      roomName = await ask('Project Room display name', roomName || 'my-project-coding');
      repoPath = await ask('Local Git repository path on this machine', repoPath || process.cwd());
      defaultPreset = await ask('Default CLI agent preset (agy | claude | codex)', defaultPreset);
      herdrSpaceId = await ask('Optional Herdr App Space ID (leave empty to skip)', herdrSpaceId);
      const skillAns = await ask('Install coding-room-bridge skill to ~/.agents/skills? (y/n)', 'y');
      installSkill = /^y/i.test(skillAns);
    } finally {
      rl?.close();
    }
  } else {
    roomName = roomName || 'my-project-coding';
    repoPath = repoPath || '/path/to/your/repo';
  }

  let wroteRoutes = false;
  let skippedRoutesReason = '';
  let exists = false;
  try {
    await access(routesPath);
    exists = true;
  } catch {
    exists = false;
  }

  const configObj = buildRoutesConfig({
    hcBin: hcBin || 'hc',
    kylonBin: kylonBin || 'kylon',
    herdrAppBin: herdrAppBin || 'herdr-app',
    agyBin: agyBin || 'agy',
    claudeBin: claudeBin || 'claude',
    codexBin: codexBin || 'codex',
    userId,
    roomId,
    roomName,
    repoPath,
    defaultPreset,
    herdrSpaceId,
    agentMention,
  });

  if (exists && !opts.force) {
    skippedRoutesReason = `${routesPath} already exists (pass --force to overwrite)`;
  } else {
    await mkdir(dirname(routesPath), { recursive: true });
    await writeFile(routesPath, JSON.stringify(configObj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    wroteRoutes = true;
  }

  let installedSkill = false;
  if (installSkill) {
    await mkdir(dirname(skillDest), { recursive: true });
    await copyFile(DEFAULT_SKILL_SRC, skillDest);
    installedSkill = true;
  }

  let wrotePlist = false;
  if (writePlist) {
    await mkdir(dirname(plistPath), { recursive: true });
    await mkdir(join(repoRoot, 'logs'), { recursive: true });
    await writeFile(
      plistPath,
      buildLaunchdPlist({ nodeBin: process.execPath, repoRoot, homeDir: homedir() }),
      'utf8'
    );
    wrotePlist = true;
  }

  const routerEntry = join(repoRoot, 'bin/herdr-acp-router.mjs');
  const linkCommand = `${kylonBin || 'kylon'} agent link --url "<YOUR_KYLON_AGENT_LINK_URL>" -- ${process.execPath} ${routerEntry}`;

  return {
    ok: true,
    routesPath,
    wroteRoutes,
    skippedRoutesReason,
    installedSkill,
    skillDest: installedSkill ? skillDest : '',
    wrotePlist,
    plistPath: wrotePlist ? plistPath : '',
    linkCommand,
    detected: { hcBin, kylonBin, herdrAppBin, agyBin, claudeBin, codexBin },
  };
}

export async function runAddProject(opts = {}) {
  const routesPath = opts.routesPath || DEFAULT_ROUTES_PATH;
  if (!opts.roomId || !opts.repoPath) {
    throw new Error('add-project requires --room-id <id> and --repo <absPath>');
  }
  const raw = await readFile(routesPath, 'utf8');
  const cfg = JSON.parse(raw);
  if (!Array.isArray(cfg.projects)) cfg.projects = [];

  const roomName = opts.roomName || opts.roomId;
  const normalizedPreset = ['agy', 'claude', 'codex'].includes(opts.defaultPreset)
    ? opts.defaultPreset
    : cfg.projects[0]?.defaultPreset || 'agy';

  const entry = {
    roomId: opts.roomId,
    roomName,
    repoPath: opts.repoPath,
    defaultPreset: normalizedPreset,
    herdrSpaceId: opts.herdrSpaceId || '',
    autoAttachNamedSessions: false,
    promptAttachNewSessions: true,
    description: `${roomName} coding lobby`,
  };

  const existingIdx = cfg.projects.findIndex((p) => p?.roomId === opts.roomId);
  const action = existingIdx >= 0 ? 'updated' : 'added';
  if (existingIdx >= 0) {
    cfg.projects[existingIdx] = { ...cfg.projects[existingIdx], ...entry };
  } else {
    cfg.projects.push(entry);
  }

  await writeFile(routesPath, JSON.stringify(cfg, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  return { ok: true, action, project: entry, totalProjects: cfg.projects.length, routesPath };
}

function usageText() {
  return [
    'Usage:',
    '  herdr-acp-setup doctor [--json] [--routes <path>] [--webhooks <path>]',
    '  herdr-acp-setup init [options]',
    '  herdr-acp-setup add-project --room-id <id> --room-name <name> --repo <path> [--preset agy|claude|codex] [--herdr-space <id>]',
    '',
    'Init / add-project options:',
    '  --user-id <id>         Your Kylon user_id (allowedUserIds allowlist)',
    '  --room-id <id>         Target Kylon project room ID',
    '  --room-name <name>     Target Kylon project room name',
    '  --repo <path>          Absolute path to your local git repository',
    '  --preset <name>        Default CLI preset: agy | claude | codex',
    '  --herdr-space <id>     Optional Herdr App Space ID for auto tab placement',
    '  --agent-mention <str>  External agent mention to strip (default: "@Coding Chief")',
    '  --install-skill        Install templates/coding-room-bridge/SKILL.md to ~/.agents/skills',
    '  --write-plist          Generate macOS launchd plist for herdr-watchd',
    '  --force                Overwrite existing config/routes.json',
    '  --yes                  Skip interactive prompts',
    '  --json                 Output machine-readable JSON',
  ].join('\n');
}

async function main() {
  const opts = parseSetupArgs(process.argv.slice(2));
  if (opts.help || opts.subcommand === 'help') {
    console.log(usageText());
    return;
  }

  if (opts.subcommand === 'doctor') {
    const res = await runDoctor(opts);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(renderDoctorReport(res));
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (opts.subcommand === 'init') {
    const res = await runInit(opts);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (res.wroteRoutes) {
      console.log(`Wrote ${res.routesPath}`);
    } else if (res.skippedRoutesReason) {
      console.log(`Skipped routes.json: ${res.skippedRoutesReason}`);
    }
    if (res.installedSkill) {
      console.log(`Installed bridge skill -> ${res.skillDest}`);
    }
    if (res.wrotePlist) {
      console.log(`Wrote macOS launchd plist -> ${res.plistPath}`);
      console.log(`Load with: launchctl bootstrap "gui/$(id -u)" "${res.plistPath}"`);
    }
    console.log('');
    console.log('Next steps:');
    console.log('  1. Verify setup:  npm run doctor');
    console.log(`  2. Link to Kylon: ${res.linkCommand}`);
    console.log('  3. Open your Kylon project room and send `!sessions` or `!new`.');
    return;
  }

  if (opts.subcommand === 'add-project') {
    const res = await runAddProject(opts);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      `${res.action === 'added' ? 'Added' : 'Updated'} project "${res.project.roomName}" (${res.project.roomId}) -> ${res.project.repoPath} in ${res.routesPath}`
    );
    console.log('Invite your existing Coding Chief agent to that room (and set it as room default), then send `!new`.');
    return;
  }

  console.error(`Unknown subcommand: ${opts.subcommand}`);
  console.log(usageText());
  process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('herdr-acp-setup.mjs')) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
