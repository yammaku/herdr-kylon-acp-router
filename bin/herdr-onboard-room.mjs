#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const DEFAULT_ROUTES_PATH = resolve(REPO_ROOT, 'config/routes.json');
const DEFAULT_WEBHOOKS_PATH = resolve(homedir(), '.config/herdr-acp-router/webhooks.json');

function execAsync(bin, args = [], { timeout = 30000 } = {}) {
  return new Promise((resolvePromise) => {
    execFile(bin, args, { timeout, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolvePromise({
        ok: !err,
        code: typeof err?.code === 'number' ? err.code : err ? 1 : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

export function parseOnboardArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const opts = {
    workspaceId: process.env.KYLON_WORKSPACE_ID || '',
    roomId: '',
    roomName: '',
    repoPath: '',
    codingChiefId: '',
    notifyUserId: '',
    spaceName: '',
    defaultPreset: 'agy',
    kylonBin: process.env.KYLON_BIN || '',
    herdrAppBin: '',
    routesPath: process.env.HERDR_ACP_CONFIG || DEFAULT_ROUTES_PATH,
    webhooksPath: process.env.HERDR_WEBHOOKS_CONFIG || DEFAULT_WEBHOOKS_PATH,
    skipWebhooks: false,
    recreateWebhooks: false,
    skipSpace: false,
    skipMainAgent: false,
    noReload: false,
    dryRun: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => (i + 1 < args.length ? args[++i] : '');
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--workspace-id' || a === '--scope-workspace') opts.workspaceId = next();
    else if (a === '--room-id' || a === '--scope-room') opts.roomId = next();
    else if (a === '--room-name') opts.roomName = next();
    else if (a === '--repo-path' || a === '--repo') opts.repoPath = next();
    else if (a === '--coding-chief-id' || a === '--agent-id') opts.codingChiefId = next();
    else if (a === '--notify-user-id' || a === '--user-id') opts.notifyUserId = next();
    else if (a === '--space-name') opts.spaceName = next();
    else if (a === '--default-preset') opts.defaultPreset = next() || 'agy';
    else if (a === '--kylon-bin') opts.kylonBin = next();
    else if (a === '--herdr-app-bin') opts.herdrAppBin = next();
    else if (a === '--routes-path') opts.routesPath = next();
    else if (a === '--webhooks-path') opts.webhooksPath = next();
    else if (a === '--skip-webhooks') opts.skipWebhooks = true;
    else if (a === '--recreate-webhooks') opts.recreateWebhooks = true;
    else if (a === '--skip-space') opts.skipSpace = true;
    else if (a === '--skip-main-agent') opts.skipMainAgent = true;
    else if (a === '--no-reload') opts.noReload = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
  }

  return opts;
}

export function deriveDisplayPrefix(roomName = '', repoPath = '') {
  const raw = String(roomName || basename(repoPath || 'project'))
    .replace(/-coding$/i, '')
    .replace(/[^A-Za-z0-9_-]+/g, ' ')
    .trim();
  if (!raw) return 'Project';
  return raw
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function buildAutomationTemplates({ roomName, roomId, codingChiefId, notifyUserId = '' }) {
  const prefix = deriveDisplayPrefix(roomName);
  const safeNotifyUser = String(notifyUserId || '').replace(/[^A-Za-z0-9_-]/g, '');

  const notifySource = `import { ctx, state } from '@kylon/workflow-sdk';

const NOTIFY_USER_ID = ${JSON.stringify(safeNotifyUser)};
const MAX_SEEN_IDS = 200;

if (ctx.trigger.kind !== 'webhook') {
  console.error(\`Ignoring non-webhook trigger kind=\${ctx.trigger.kind}\`);
  process.exit(0);
}

const rawPayload = ctx.trigger.bodyTruncated
  ? await ctx.trigger.body.json()
  : ctx.trigger.bodyJson;

if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
  console.error('Invalid webhook payload: expected JSON object');
  process.exit(1);
}

const payload = rawPayload as Record<string, unknown>;
const eventId = typeof payload.eventId === 'string' ? payload.eventId.trim() : '';
const source = typeof payload.source === 'string' ? payload.source.trim().slice(0, 64) : '';
const body = typeof payload.body === 'string' ? payload.body.trim().slice(0, 4000) : '';
const title = typeof payload.title === 'string' ? payload.title.trim().slice(0, 120) : '';
const urgent = payload.urgent === true;
const threadRootId =
  typeof payload.threadRootId === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(payload.threadRootId.trim())
    ? payload.threadRootId.trim()
    : '';

if (!eventId || eventId.length > 128) {
  console.error('Rejected payload: missing or invalid eventId');
  process.exit(1);
}
if (!source || !body) {
  console.error(\`Rejected payload eventId=\${eventId}: missing source or body\`);
  process.exit(1);
}

const apiBase = (process.env.P2_API_BASE || '').replace(/\\/+$/, '');
const apiToken = process.env.KYLON_API_TOKEN || '';
if (!apiBase || !apiToken) {
  console.error(\`Missing runtime workspace API config for eventId=\${eventId}\`);
  process.exit(1);
}

const prev = await state.get({ view: 'latest' });
const prevSeen: string[] = Array.isArray((prev?.state as Record<string, unknown> | undefined)?.seenEventIds)
  ? ((prev.state as Record<string, unknown>).seenEventIds as string[])
  : [];

if (prevSeen.includes(eventId)) {
  console.log(\`Duplicate eventId=\${eventId} suppressed\`);
  process.exit(0);
}

const headerParts = [\`[\${source}]\`];
if (title) headerParts.push(title);
const mentionPrefix = urgent && NOTIFY_USER_ID ? \`@\${NOTIFY_USER_ID} \` : '';
const messageText = \`\${mentionPrefix}\${headerParts.join(' · ')}\\n\${body}\`;

if (threadRootId) {
  const resp = await fetch(\`\${apiBase}/workspaces/\${ctx.workspaceId}/rooms/\${ctx.roomId}/agent/threads\`, {
    method: 'POST',
    headers: {
      Authorization: \`Bearer \${apiToken}\`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      target_type: 'message',
      target_id: threadRootId,
      text: messageText,
      mentions: urgent && NOTIFY_USER_ID ? [NOTIFY_USER_ID] : [],
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    console.error(\`Thread delivery failed eventId=\${eventId} status=\${resp.status} body=\${errText.slice(0, 300)}\`);
    process.exit(1);
  }
} else {
  const resp = await fetch(\`\${apiBase}/workspaces/\${ctx.workspaceId}/rooms/\${ctx.roomId}/messages/ui\`, {
    method: 'POST',
    headers: {
      Authorization: \`Bearer \${apiToken}\`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      fallback_text: messageText,
      blocks: [{ type: 'markdown', content: messageText }],
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    console.error(\`Room notice delivery failed eventId=\${eventId} status=\${resp.status} body=\${errText.slice(0, 300)}\`);
    process.exit(1);
  }
}

const nextSeen = [...prevSeen, eventId].slice(-MAX_SEEN_IDS);
const saved = await state.set(
  { seenEventIds: nextSeen, lastEventId: eventId, lastSource: source, lastThreadRootId: threadRootId || null, updatedAt: ctx.now() },
  { schemaVersion: '2', validationStatus: 'passed' }
);
if (!saved?.saved) {
  console.error(\`Delivered eventId=\${eventId} but failed to persist idempotency state\`);
  process.exit(1);
}

console.log(\`Published notification eventId=\${eventId} source=\${source} thread=\${threadRootId || 'room'} urgent=\${urgent}\`);
`;

  const notifyProcess = [
    `# ${prefix} Chief Proactive Notification (Thread-Scoped Webhook Automation)`,
    '',
    `- Trigger: Webhook capability URL (\`--provider generic\`) on \`${roomName}\` (\`${roomId}\`), \`--no-publish\`.`,
    '- Payload JSON: `{ eventId: string, source: string, body: string, title?: string, urgent?: boolean, threadRootId?: string }`.',
    '- Idempotency: Deduplicated by `eventId` via durable `state.get`/`state.set` (bounded last 200 IDs); state committed only after confirmed 2xx delivery.',
    `- Effects: Delivers directly into \`threadRootId\` via Pure Cloud Thread API (without activating Coding Chief) or posts a non-activating UI notice in \`${roomName}\` if \`threadRootId\` is omitted.`,
  ].join('\n');

  const richInstructions = [
    '[herdr-async-deliver]',
    '当本 Webhook 被触发时，从触发负载中读取 eventId 与 nonce，校验本机暂存清单后直接上传本地附件并在对应会话 Thread 中发布消息与原生交互卡片，完成后返回 NO_REPLY。',
  ].join('\n');

  const richProcess = [
    `# ${prefix} Chief Rich Async Delivery (External-Agent Webhook Automation)`,
    '',
    '1. Local `herdr-watchd` stages a 0600 manifest (`.async-deliveries/<eventId>.json`) with a 32-hex cryptographic `nonce` and POSTs `{ kind: "herdr_async_deliver", eventId, nonce, target, threadRootId }` to this `--no-publish` webhook.',
    `2. Kylon wakes Coding Chief (\`${codingChiefId}\`, zero-LLM \`herdr-acp-router\`) silently with live \`$KYLON_API_TOKEN\`.`,
    '3. `herdr-acp-router` verifies `eventId + nonce`, uploads validated local files directly into the Room, posts inline into `threadRootId` via `thread msg --file-ids ... --notify-only`, renders `KYLON_HTML` and `KYLON_CARD`, and exits with `NO_REPLY`.',
  ].join('\n');

  const spawnSource = `import { ctx, state, sendMessage } from '@kylon/workflow-sdk';

const MAX_SEEN_IDS = 200;

if (ctx.trigger.kind !== 'webhook') {
  console.error(\`Ignoring non-webhook trigger kind=\${ctx.trigger.kind}\`);
  process.exit(0);
}

const rawPayload = ctx.trigger.bodyTruncated
  ? await ctx.trigger.body.json()
  : ctx.trigger.bodyJson;

if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
  console.error('Invalid webhook payload: expected JSON object');
  process.exit(1);
}

const payload = rawPayload as Record<string, unknown>;
const eventId = typeof payload.eventId === 'string' ? payload.eventId.trim() : '';
const target = typeof payload.target === 'string' ? payload.target.trim() : '';
const bindNonce = typeof payload.bindNonce === 'string' ? payload.bindNonce.trim().toLowerCase() : '';
const fromTarget = typeof payload.fromTarget === 'string' ? payload.fromTarget.trim() : '';
const title = typeof payload.title === 'string' ? payload.title.trim().slice(0, 120) : '';
const note = typeof payload.note === 'string' ? payload.note.trim().slice(0, 1500) : '';
const agent = typeof payload.agent === 'string' ? payload.agent.trim().slice(0, 64) : '';
const cwd = typeof payload.cwd === 'string' ? payload.cwd.trim().slice(0, 260) : '';

if (!eventId || eventId.length > 128) {
  console.error('Rejected payload: missing or invalid eventId');
  process.exit(1);
}
if (!/^[A-Za-z0-9._-]{1,64}$/.test(target)) {
  console.error(\`Rejected payload eventId=\${eventId}: invalid target\`);
  process.exit(1);
}
if (!/^[a-f0-9]{16,64}$/.test(bindNonce)) {
  console.error(\`Rejected payload eventId=\${eventId}: invalid bindNonce\`);
  process.exit(1);
}
if (fromTarget && !/^[A-Za-z0-9._-]{1,64}$/.test(fromTarget)) {
  console.error(\`Rejected payload eventId=\${eventId}: invalid fromTarget\`);
  process.exit(1);
}

const prev = await state.get({ view: 'latest' });
const prevSeen: string[] = Array.isArray((prev?.state as Record<string, unknown> | undefined)?.seenEventIds)
  ? ((prev.state as Record<string, unknown>).seenEventIds as string[])
  : [];

if (prevSeen.includes(eventId)) {
  console.log(\`Duplicate spawn eventId=\${eventId} suppressed\`);
  process.exit(0);
}

const nextSeen = [...prevSeen, eventId].slice(-MAX_SEEN_IDS);
const saved = await state.set(
  { seenEventIds: nextSeen, lastEventId: eventId, lastTarget: target, updatedAt: ctx.now() },
  { schemaVersion: '1', validationStatus: 'passed' }
);
if (!saved?.saved) {
  console.error(\`Failed to persist spawn idempotency state for eventId=\${eventId}\`);
  process.exit(1);
}

const displayTitle = title || (fromTarget ? \`\${target} — 接棒 \${fromTarget}\` : target);
const meta = [agent, cwd].filter(Boolean).join(' · ');
const lines = [
  \`新会话 \\\`\${target}\\\` 已上线\${fromTarget ? \`（接棒 \\\`\${fromTarget}\\\`）\` : ''}\${meta ? \` · \${meta}\` : ''}\`,
];
if (note) {
  lines.push(note);
}
lines.push(\`[title:\${displayTitle}]\`);
lines.push(fromTarget ? \`[bind:\${target}:\${bindNonce}:from=\${fromTarget}]\` : \`[bind:\${target}:\${bindNonce}]\`);

await sendMessage(lines.join('\\n'));
console.log(\`Spawned session thread root eventId=\${eventId} target=\${target} from=\${fromTarget || 'none'}\`);
`;

  const spawnProcess = [
    `# ${prefix} Coding Session Thread Spawner (Webhook Automation)`,
    '',
    `- Trigger: Webhook capability URL (\`--provider generic\`) on \`${roomName}\` (\`${roomId}\`), \`--publish --activate-output ${codingChiefId}\`.`,
    '- Payload JSON: `{ eventId: string, target: string, bindNonce: string, fromTarget?: string, title?: string, note?: string, agent?: string, cwd?: string }`.',
    '- Security: One-time hex `bindNonce` is verified locally by `herdr-acp-router` against `hc get <target>` (`labels.kylon_bind`) and immediately cleared on match.',
    '- Idempotency: Deduplicated by `eventId` via durable `state.get`/`state.set` (bounded last 200 IDs).',
  ].join('\n');

  return {
    notify: {
      name: `${prefix} Chief 异步通知接收器`,
      goal: `接收本机 ${prefix} Chief 发出的异步进展，按 eventId 幂等去重后直接发布到 ${roomName}，不回环触发 Coding Chief。`,
      message: notifySource,
      process: notifyProcess,
      ext: '.ts',
      publish: false,
      activateOutput: '',
    },
    rich: {
      name: `${prefix} Chief 富媒体异步投递器`,
      goal: `由本机 herdr-watchd 通过轻量 eventId+nonce Webhook 静默唤醒 Coding Chief，直接上传本地截图/HTML 附件并在对应 Thread 内渲染原生交互卡片（零模型开销，零房间噪音）。`,
      message: richInstructions,
      process: richProcess,
      ext: '.txt',
      publish: false,
      activateOutput: '',
    },
    spawn: {
      name: `${prefix} Chief 会话开线接收器`,
      goal: `接收本机 chief-thread 发出的新会话/交接开线请求，按 eventId 幂等去重后在 ${roomName} 创建独立 Thread 并唤醒 Coding Chief 校验一次性本机 nonce 完成绑定与旧线程归档。`,
      message: spawnSource,
      process: spawnProcess,
      ext: '.ts',
      publish: true,
      activateOutput: codingChiefId,
    },
  };
}

export function parseWorkflowCreateOutput(rawText = '') {
  const txt = String(rawText || '');
  const idMatch =
    txt.match(/\/workflows\/([a-f0-9]{12})/) ||
    txt.match(/\b(?:workflow(?:_id|\s+id)?|id)[:=\s]+([a-f0-9]{12})\b/i);
  const urlMatch = txt.match(/https:\/\/[^\s"`'<>]+webhook[^\s"`'<>]*/i) || txt.match(/https:\/\/[^\s"`'<>]+/i);
  const epMatch = txt.match(/endpoint(?:Id|_id|\s+id)?[:=\s]+([a-f0-9]{12})/i);
  return {
    id: idMatch ? idMatch[1] : '',
    url: urlMatch ? urlMatch[0] : '',
    endpointId: epMatch ? epMatch[1] : '',
  };
}

export function parseExistingWorkflowIds(listOutput = '', expectedNames = []) {
  const found = [];
  const lines = String(listOutput || '').split(/\r?\n/);
  for (const line of lines) {
    const idMatch = line.match(/\bid=([a-f0-9]{12})\b/) || line.match(/\/workflows\/([a-f0-9]{12})/);
    if (!idMatch) continue;
    const id = idMatch[1];
    const matchedName = expectedNames.find((name) => line.includes(name));
    if (matchedName) {
      found.push({ id, name: matchedName });
    }
  }
  return found;
}

async function readJsonSafe(fp, fallback) {
  try {
    return JSON.parse(await readFile(fp, 'utf8'));
  } catch {
    return fallback;
  }
}

async function ensureDirFor(filePath, mode = 0o700) {
  await mkdir(dirname(filePath), { recursive: true, mode });
}

export async function runOnboardRoom(opts, { execFn = execAsync, platform = process.platform, uid = process.getuid?.() } = {}) {
  const missing = [];
  if (!opts.workspaceId) missing.push('--workspace-id');
  if (!opts.roomId) missing.push('--room-id');
  if (!opts.roomName) missing.push('--room-name');
  if (!opts.repoPath) missing.push('--repo-path');
  if (!opts.codingChiefId) missing.push('--coding-chief-id');
  if (missing.length > 0) {
    throw new Error(`Missing required flag(s): ${missing.join(', ')}`);
  }

  const repoPath = resolve(opts.repoPath);
  const st = await stat(repoPath).catch(() => null);
  if (!st || !st.isDirectory()) {
    throw new Error(`Local repo path does not exist or is not a directory: ${repoPath}`);
  }

  const routesCfg = await readJsonSafe(opts.routesPath, {});
  const kylonBin = opts.kylonBin || routesCfg.kylonBin || 'kylon';
  const herdrAppBin = opts.herdrAppBin || routesCfg.herdrAppBin || '';
  const notifyUserId =
    opts.notifyUserId ||
    (Array.isArray(routesCfg.allowedUserIds) && routesCfg.allowedUserIds[0]) ||
    '';
  const spaceName = opts.spaceName || deriveDisplayPrefix(opts.roomName, repoPath);

  const summary = {
    ok: true,
    dryRun: Boolean(opts.dryRun),
    workspaceId: opts.workspaceId,
    roomId: opts.roomId,
    roomName: opts.roomName,
    repoPath,
    codingChiefId: opts.codingChiefId,
    herdrSpaceId: '',
    herdrSpaceAction: 'skipped',
    webhooks: {
      action: opts.skipWebhooks ? 'skipped' : 'pending',
      notifyId: '',
      richId: '',
      spawnId: '',
      transferred: { notify: false, rich: false, spawn: false },
      richPromoted: false,
      savedToWebhooksJson: false,
      warnings: [],
    },
    routesUpdated: false,
    mainAgentUpdated: false,
    watcherReloaded: false,
  };

  if (opts.dryRun) {
    summary.webhooks.action = opts.skipWebhooks ? 'skipped' : 'would_create_save_and_transfer';
    summary.herdrSpaceAction = opts.skipSpace ? 'skipped' : 'would_reuse_or_create';
    return summary;
  }

  // Step 1: Reuse or create a dedicated Herdr Space (never stealing desktop focus)
  if (!opts.skipSpace && herdrAppBin) {
    const lsRes = await execFn(herdrAppBin, ['ls'], { timeout: 8000 });
    let matchedSpaceId = '';
    if (lsRes.ok && lsRes.stdout) {
      try {
        const parsed = JSON.parse(lsRes.stdout);
        const match = (parsed?.spaces || []).find((s) => s?.folder && resolve(s.folder) === repoPath);
        if (match?.id) matchedSpaceId = match.id;
      } catch {
        // Ignore parse failure and fall back to creating a space
      }
    }
    if (matchedSpaceId) {
      summary.herdrSpaceId = matchedSpaceId;
      summary.herdrSpaceAction = 'reused';
    } else {
      const payload = JSON.stringify({ name: spaceName, folder: repoPath, focus: false });
      const mkRes = await execFn(herdrAppBin, ['do', 'space.new', payload], { timeout: 10000 });
      if (mkRes.ok && mkRes.stdout) {
        try {
          const created = JSON.parse(mkRes.stdout);
          if (created?.space) {
            summary.herdrSpaceId = created.space;
            summary.herdrSpaceAction = 'created';
          }
        } catch {
          summary.herdrSpaceAction = 'created_unparsed';
        }
      } else {
        summary.herdrSpaceAction = 'failed';
      }
    }
  }

  // Step 2: Create 3 room-scoped webhook Automations, persist URLs to webhooks.json FIRST, then transfer
  if (!opts.skipWebhooks) {
    const templates = buildAutomationTemplates({
      roomName: opts.roomName,
      roomId: opts.roomId,
      codingChiefId: opts.codingChiefId,
      notifyUserId,
    });
    const expectedNames = [templates.notify.name, templates.rich.name, templates.spawn.name];

    const listRes = await execFn(
      kylonBin,
      ['workspace', 'workflow', 'list', '--room', opts.roomId, '--scope-workspace', opts.workspaceId],
      { timeout: 15000 }
    );
    const existing = listRes.ok ? parseExistingWorkflowIds(listRes.stdout, expectedNames) : [];

    if (existing.length > 0 && !opts.recreateWebhooks) {
      summary.webhooks.action = 'existing_preserved';
      summary.webhooks.warnings.push(
        `Found ${existing.length} existing bridge Automation(s) in ${opts.roomName}; pass --recreate-webhooks to archive and recreate them.`
      );
      for (const item of existing) {
        if (item.name === templates.notify.name) summary.webhooks.notifyId = item.id;
        if (item.name === templates.rich.name) summary.webhooks.richId = item.id;
        if (item.name === templates.spawn.name) summary.webhooks.spawnId = item.id;
      }
    } else {
      if (existing.length > 0 && opts.recreateWebhooks) {
        for (const item of existing) {
          await execFn(
            kylonBin,
            [
              'workspace',
              'workflow',
              'archive',
              item.id,
              '--scope-workspace',
              opts.workspaceId,
              '--scope-room',
              opts.roomId,
            ],
            { timeout: 15000 }
          );
        }
      }

      const tmpDir = await mkdtemp(join(tmpdir(), 'herdr-onboard-wf-'));
      try {
        const created = {};
        for (const key of ['notify', 'rich', 'spawn']) {
          const tpl = templates[key];
          const msgFile = join(tmpDir, `${key}${tpl.ext}`);
          const procFile = join(tmpDir, `${key}-process.md`);
          await writeFile(msgFile, tpl.message, 'utf8');
          await writeFile(procFile, tpl.process, 'utf8');

          const createArgs = [
            'workspace',
            'workflow',
            'create',
            '--scope-workspace',
            opts.workspaceId,
            '--room',
            opts.roomId,
            '--name',
            tpl.name,
            '--goal',
            tpl.goal,
            '--process-file',
            procFile,
            '--message-file',
            msgFile,
            '--trigger',
            'webhook',
            '--provider',
            'generic',
            ...(tpl.publish ? ['--publish'] : ['--no-publish']),
            ...(tpl.activateOutput ? ['--activate-output', tpl.activateOutput] : []),
            '--enable',
          ];

          const res = await execFn(kylonBin, createArgs, { timeout: 30000 });
          if (!res.ok) {
            throw new Error(`Failed to create ${key} Automation: ${(res.stderr || res.stdout).trim().slice(0, 300)}`);
          }
          const parsed = parseWorkflowCreateOutput(`${res.stdout}\n${res.stderr}`);
          if (!parsed.id || !parsed.url) {
            throw new Error(`Created ${key} Automation but could not parse id/url from CLI output`);
          }
          created[key] = parsed;
        }

        summary.webhooks.notifyId = created.notify.id;
        summary.webhooks.richId = created.rich.id;
        summary.webhooks.spawnId = created.spawn.id;

        // CRITICAL: Persist all 3 webhook URLs to webhooks.json BEFORE attempting any transfer!
        // Keep `richUrl` empty and stage it in `_pendingRichUrl` until transfer to Coding Chief succeeds.
        await ensureDirFor(opts.webhooksPath, 0o700);
        const existingWh = await readJsonSafe(opts.webhooksPath, {});
        existingWh[opts.roomName] = {
          roomId: opts.roomId,
          workflowId: created.notify.id,
          url: created.notify.url,
          spawnWorkflowId: created.spawn.id,
          spawnEndpointId: created.spawn.endpointId || '',
          spawnUrl: created.spawn.url,
          richWorkflowId: created.rich.id,
          richEndpointId: created.rich.endpointId || '',
          richUrl: '',
          _pendingRichUrl: created.rich.url,
        };
        await writeFile(opts.webhooksPath, JSON.stringify(existingWh, null, 2) + '\n', { mode: 0o600 });
        await chmod(opts.webhooksPath, 0o600).catch(() => {});
        summary.webhooks.savedToWebhooksJson = true;
        summary.webhooks.action = 'created_and_saved';

        // Transfer all 3 Automations to Coding Chief
        for (const key of ['notify', 'rich', 'spawn']) {
          const wfId = created[key].id;
          const trRes = await execFn(
            kylonBin,
            [
              'workspace',
              'workflow',
              'transfer',
              wfId,
              '--to-agent',
              opts.codingChiefId,
              '--scope-workspace',
              opts.workspaceId,
              '--scope-room',
              opts.roomId,
            ],
            { timeout: 20000 }
          );
          if (trRes.ok) {
            summary.webhooks.transferred[key] = true;
          } else {
            summary.webhooks.warnings.push(
              `Transfer failed for ${key} (${wfId}): ${(trRes.stderr || trRes.stdout).trim().slice(0, 220)}`
            );
          }
        }

        // Promote `_pendingRichUrl` -> `richUrl` ONLY once rich Automation belongs to Coding Chief
        if (summary.webhooks.transferred.rich) {
          const updatedWh = await readJsonSafe(opts.webhooksPath, {});
          if (updatedWh[opts.roomName]?._pendingRichUrl) {
            updatedWh[opts.roomName].richUrl = updatedWh[opts.roomName]._pendingRichUrl;
            delete updatedWh[opts.roomName]._pendingRichUrl;
            await writeFile(opts.webhooksPath, JSON.stringify(updatedWh, null, 2) + '\n', { mode: 0o600 });
            await chmod(opts.webhooksPath, 0o600).catch(() => {});
            summary.webhooks.richPromoted = true;
            summary.webhooks.action = 'created_saved_and_transferred';
          }
        }
      } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  // Step 3: Upsert project lobby mapping into config/routes.json (preserving all existing projects & routes)
  const freshRoutes = await readJsonSafe(opts.routesPath, {});
  freshRoutes.projects = Array.isArray(freshRoutes.projects) ? freshRoutes.projects : [];
  const existingIdx = freshRoutes.projects.findIndex(
    (p) => p?.roomId === opts.roomId || p?.roomName === opts.roomName
  );
  const existingEntry = existingIdx >= 0 ? freshRoutes.projects[existingIdx] : {};
  const nextEntry = {
    ...existingEntry,
    roomId: opts.roomId,
    roomName: opts.roomName,
    repoPath,
    defaultPreset: opts.defaultPreset || existingEntry.defaultPreset || 'agy',
    ...(summary.herdrSpaceId ? { herdrSpaceId: summary.herdrSpaceId } : {}),
    autoAttachNamedSessions: false,
    promptAttachNewSessions: true,
    description: existingEntry.description || `${spaceName} project lobby`,
  };
  if (existingIdx >= 0) {
    freshRoutes.projects[existingIdx] = nextEntry;
  } else {
    freshRoutes.projects.push(nextEntry);
  }
  await ensureDirFor(opts.routesPath, 0o755);
  await writeFile(opts.routesPath, JSON.stringify(freshRoutes, null, 2) + '\n', 'utf8');
  summary.routesUpdated = true;

  // Step 4: Switch room default Agent to Coding Chief
  if (!opts.skipMainAgent) {
    const updRes = await execFn(
      kylonBin,
      [
        'workspace',
        'room',
        'update',
        opts.roomId,
        '--main-agent',
        opts.codingChiefId,
        '--current-user',
        '--scope-workspace',
        opts.workspaceId,
      ],
      { timeout: 15000 }
    );
    if (updRes.ok) {
      summary.mainAgentUpdated = true;
    } else {
      summary.webhooks.warnings.push(
        `Room main-agent update skipped/failed: ${(updRes.stderr || updRes.stdout).trim().slice(0, 220)}`
      );
    }
  }

  // Step 5: Reload herdr-watchd cleanly (macOS launchd)
  if (!opts.noReload && platform === 'darwin' && typeof uid === 'number') {
    const kickRes = await execFn('launchctl', ['kickstart', '-k', `gui/${uid}/io.herdr.acp-watcher`], {
      timeout: 8000,
    });
    summary.watcherReloaded = kickRes.ok;
  }

  return summary;
}

function printHelp() {
  console.log(`Usage: node bin/herdr-onboard-room.mjs [options]

Deterministically onboards a Kylon Room to a local git repository for herdr-acp-router:
  1. Reuses or creates a Herdr Space for --repo-path (focus: false)
  2. Creates the 3 room-scoped webhook Automations (notify, rich async, thread spawn)
  3. Saves all 3 webhook URLs to webhooks.json (mode 0600) BEFORE transferring
  4. Transfers all 3 Automations to --coding-chief-id and promotes richUrl once transferred
  5. Upserts the project entry in config/routes.json
  6. Switches the room's default Agent to --coding-chief-id (--current-user)
  7. Reloads io.herdr.acp-watcher (without interrupting running Chiefs)

Required flags:
  --workspace-id <id>       Kylon workspace ID (or $KYLON_WORKSPACE_ID)
  --room-id <id>            Target Kylon room ID (run from inside this room!)
  --room-name <name>        Target Kylon room name (e.g. qcam-coding)
  --repo-path <path>        Absolute local repository path
  --coding-chief-id <id>    Coding Chief agent ID in this workspace

Optional flags:
  --notify-user-id <id>     Human user_id to @mention on urgent async alerts
  --space-name <name>       Herdr Space name (defaults to derived room prefix)
  --default-preset <p>      Default CLI preset: agy | claude | codex (default: agy)
  --recreate-webhooks       Archive existing bridge Automations in this room first
  --skip-webhooks           Skip Automation creation & webhooks.json update
  --skip-space              Skip Herdr Space creation
  --skip-main-agent         Skip room default Agent update
  --no-reload               Skip launchctl kickstart of io.herdr.acp-watcher
  --dry-run                 Validate inputs and print plan without mutating anything
  --json                    Print machine-readable JSON summary (URLs always redacted)
`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseOnboardArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  runOnboardRoom(opts)
    .then((summary) => {
      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(`Onboarded ${summary.roomName} (${summary.roomId}) -> ${summary.repoPath}`);
        console.log(`  Herdr Space: ${summary.herdrSpaceId || 'none'} (${summary.herdrSpaceAction})`);
        console.log(`  Webhooks: ${summary.webhooks.action} (notify=${summary.webhooks.notifyId || '-'}, rich=${summary.webhooks.richId || '-'}, spawn=${summary.webhooks.spawnId || '-'})`);
        console.log(`  routes.json: ${summary.routesUpdated ? 'updated' : 'unchanged'} | mainAgent: ${summary.mainAgentUpdated ? 'updated' : 'unchanged'} | watchd: ${summary.watcherReloaded ? 'reloaded' : 'unchanged'}`);
        if (summary.webhooks.warnings.length > 0) {
          console.log('  Warnings:');
          for (const w of summary.webhooks.warnings) console.log(`    - ${w}`);
        }
      }
    })
    .catch((err) => {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    });
}
