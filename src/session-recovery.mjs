import { basename } from 'node:path';
import { homedir } from 'node:os';
import {
  detectProviderFromInfo,
  extractAgySessionId,
} from './context-handoff.mjs';
import { extractClaudeSessionId } from './claude-transcript.mjs';
import {
  resolveAgyTranscriptPathForTurn,
  resolveCodexTranscriptPathForTurn,
} from './native-transcript.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHELL_NAMES = new Set(['zsh', 'bash', 'sh', 'fish', 'dash', 'tcsh', 'csh', 'ksh', 'nu']);
const HC_VALID_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const HC_ID_SHAPED_RE = /^(?:[^/]+\/)?t[0-9a-z]+$/i;

export function isHcIdShapedName(name) {
  return HC_ID_SHAPED_RE.test(String(name || '').trim());
}

export function isValidHcName(name) {
  const s = String(name || '').trim();
  return Boolean(s) && HC_VALID_NAME_RE.test(s) && !isHcIdShapedName(s);
}

function sanitizeHcNameCandidate(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-_.]+$/, '')
    .slice(0, 32);
  return isValidHcName(cleaned) ? cleaned : '';
}

/**
 * Derive a valid `hc run --name` value for respawning a terminal.
 * `herdr-core` rejects names shaped like terminal IDs (e.g. `t7`, `t1rw`), so when a route
 * was bound by address rather than a durable name, derive a clean name from `info.name`,
 * `route.title` (e.g. `"creative-chief-2 — loaf-coding"` -> `"creative-chief-2"`), or
 * a safe `session-<id>` fallback.
 */
export function deriveValidHcName({ target = '', route = null, info = null } = {}) {
  if (isValidHcName(target)) return String(target).trim();
  if (isValidHcName(info?.name)) return String(info.name).trim();

  const titlePrefix = String(route?.title || '')
    .split(/\s+[—–-]\s+|\s*\/\s*/)
    .map((s) => s.trim())
    .find(Boolean);
  const fromTitle = sanitizeHcNameCandidate(titlePrefix);
  if (fromTitle) return fromTitle;

  const fromTarget = sanitizeHcNameCandidate(`session-${String(target || '').replace(/[^a-z0-9._-]+/gi, '-')}`);
  return fromTarget || 'chief-session';
}

function extractAnyResumeSessionId(info) {
  return extractAgySessionId(info) || extractClaudeSessionId(info) || extractCodexResumeIdFromArgv(info) || null;
}

function normalizeCwd(p) {
  return String(p || '').trim().replace(/\/+$/, '');
}

async function findExistingLiveResumedSession({ hc, sessionId = null, cwd = '', preferredNames = [] } = {}) {
  if (typeof hc?.list !== 'function' || typeof hc?.get !== 'function') return null;
  let terminals;
  try {
    terminals = await hc.list();
  } catch {
    return null;
  }
  if (!Array.isArray(terminals) || terminals.length === 0) return null;

  const targetCwd = normalizeCwd(cwd);
  const preferredLower = new Set(preferredNames.map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
  const liveCandidates = terminals.filter((t) => t?.state === 'live' && t?.address);
  let nameMatchFallback = null;

  for (const term of liveCandidates) {
    // Fast skip obvious bare shells unless their name explicitly matches a preferred target
    const isLikelyBareShell = SHELL_NAMES.has(String(term.agent || '').toLowerCase()) && !term.status;
    if (isLikelyBareShell && !preferredLower.has(String(term.name || '').toLowerCase())) {
      continue;
    }

    let candInfo;
    try {
      candInfo = await hc.get(term.address);
    } catch {
      continue;
    }
    if (!candInfo || candInfo.state !== 'live' || isBareShellSession(candInfo)) continue;

    const adoptedTarget = isValidHcName(candInfo.name) ? candInfo.name.trim() : candInfo.address || term.address;
    if (sessionId && extractAnyResumeSessionId(candInfo) === sessionId) {
      return { adoptedTarget, info: candInfo, matchReason: 'session_id' };
    }

    if (
      !nameMatchFallback &&
      preferredLower.size > 0 &&
      candInfo.name &&
      preferredLower.has(String(candInfo.name).trim().toLowerCase())
    ) {
      const candCwd = normalizeCwd(candInfo.foreground?.cwd || candInfo.cwd);
      if (!targetCwd || !candCwd || candCwd === targetCwd) {
        nameMatchFallback = { adoptedTarget, info: candInfo, matchReason: 'name_and_cwd' };
      }
    }
  }

  return nameMatchFallback;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function shellQuote(arg) {
  return `'${String(arg ?? '').replace(/'/g, `'\\''`)}'`;
}

/**
 * Detect a `keep: true` terminal slot that respawned as a bare login shell after host/daemon reboot
 * (e.g. `argv: ["/bin/zsh", "-l"]`, `status: null`, root pid === foreground pid).
 * Strictly requires `!info.status?.app` and root shell match so a live CLI agent running a child
 * shell command NEVER triggers a false positive.
 */
export function isBareShellSession(info) {
  if (!info || info.state !== 'live') return false;
  if (info.status?.app) return false;

  const fgName = basename(String(info.foreground?.name || info.foreground?.argv?.[0] || '')).toLowerCase();
  const rootName = basename(String(info.argv?.[0] || '')).toLowerCase();
  const shellName = fgName || rootName;
  if (!SHELL_NAMES.has(shellName)) return false;

  if (
    info.foreground?.pid != null &&
    info.pid != null &&
    Number(info.foreground.pid) !== Number(info.pid)
  ) {
    return false;
  }
  return true;
}

/**
 * Detect a session stopped unintentionally by a host or herdr-core daemon restart.
 * Intentionally exited sessions (e.g. one-off helpers or handed-over threads) return false.
 */
export function isRestartStoppedSession(info) {
  return Boolean(info && info.state === 'finished' && info.reason === 'stopped_by_restart');
}

export function needsRestartRecovery(info) {
  return isRestartStoppedSession(info) || isBareShellSession(info);
}

export function extractSessionIdFromTranscriptPath(transcriptPath) {
  const fp = String(transcriptPath || '').trim();
  if (!fp) return null;

  // Antigravity: ~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript[_full].jsonl
  const agyMatch = fp.match(/\/brain\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i);
  if (agyMatch && UUID_RE.test(agyMatch[1])) return agyMatch[1];

  // Codex: .../rollout-<ts>-<uuid>.jsonl
  const codexMatch = fp.match(/rollout-[^/]+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
  if (codexMatch && UUID_RE.test(codexMatch[1])) return codexMatch[1];

  // Claude Code: ~/.claude/projects/<encoded>/<uuid>.jsonl
  const claudeMatch = fp.match(/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
  if (claudeMatch && UUID_RE.test(claudeMatch[1])) return claudeMatch[1];

  return null;
}

export function inferProviderFromTranscriptPath(transcriptPath) {
  const fp = String(transcriptPath || '').trim();
  if (!fp) return 'unknown';
  if (fp.includes('/antigravity-cli/brain/')) return 'agy';
  if (fp.includes('/.claude/projects/')) return 'claude';
  if (fp.includes('/.codex/sessions/')) return 'codex';
  return 'unknown';
}

function extractCodexResumeIdFromArgv(info) {
  const lists = [info?.foreground?.argv, info?.argv].filter(Array.isArray);
  for (const argv of lists) {
    for (let i = 0; i < argv.length - 1; i++) {
      const flag = String(argv[i] || '');
      if (flag === 'resume' || flag === '--resume' || flag === '-r') {
        const val = String(argv[i + 1] || '').trim();
        if (UUID_RE.test(val)) return val;
      }
      const eq = flag.match(/^--resume=([0-9a-f-]{36})$/i);
      if (eq && UUID_RE.test(eq[1])) return eq[1];
    }
  }
  return null;
}

function extractFlagsFromArgv(info) {
  const lists = [info?.foreground?.argv, info?.argv].filter(Array.isArray);
  let model = '';
  let effort = '';
  let permission = '';

  for (const argv of lists) {
    for (let i = 0; i < argv.length; i++) {
      const tok = String(argv[i] || '');
      const next = i + 1 < argv.length ? String(argv[i + 1] || '') : '';
      if ((tok === '--model' || tok === '-m') && next && !model) {
        model = next.trim();
        i++;
      } else if (tok.startsWith('--model=') && !model) {
        model = tok.slice('--model='.length).trim();
      } else if (tok === '--effort' && next && !effort) {
        effort = next.trim();
        i++;
      } else if (tok.startsWith('--effort=') && !effort) {
        effort = tok.slice('--effort='.length).trim();
      } else if (tok === '--dangerously-skip-permissions' || tok === '--dangerously-bypass-approvals-and-sandbox') {
        if (!permission) permission = 'bypass';
      } else if (tok === '--permission-mode' && next && !permission) {
        permission = next.trim();
        i++;
      }
    }
  }
  return { model, effort, permission };
}

/**
 * Capture durable resume metadata from a live CLI session so post-reboot recovery restores the
 * exact provider, active session UUID, working directory, model, effort, permission, and Herdr tab.
 * Never overwrites valid metadata with a bare-shell or non-live snapshot.
 */
export function captureResumeMeta({
  info,
  transcriptPath = '',
  project = null,
  existingMeta = null,
} = {}) {
  if (!info || info.state !== 'live' || isBareShellSession(info)) {
    return existingMeta || null;
  }

  const provider =
    detectProviderFromInfo(info) !== 'unknown'
      ? detectProviderFromInfo(info)
      : inferProviderFromTranscriptPath(transcriptPath) !== 'unknown'
        ? inferProviderFromTranscriptPath(transcriptPath)
        : existingMeta?.provider || 'unknown';

  if (provider === 'unknown') return existingMeta || null;

  const sessionId =
    extractSessionIdFromTranscriptPath(transcriptPath) ||
    (provider === 'agy' ? extractAgySessionId(info) : null) ||
    (provider === 'claude' ? extractClaudeSessionId(info) : null) ||
    (provider === 'codex' ? extractCodexResumeIdFromArgv(info) : null) ||
    existingMeta?.sessionId ||
    null;

  const { model, effort, permission } = extractFlagsFromArgv(info);
  const home = homedir();
  const liveCwd = String(info.foreground?.cwd || info.cwd || '').trim();
  const cwd =
    liveCwd && (liveCwd !== home || !project?.repoPath)
      ? liveCwd
      : existingMeta?.cwd || project?.repoPath || liveCwd || '';

  return {
    provider,
    ...(sessionId ? { sessionId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(model || existingMeta?.model ? { model: model || existingMeta.model } : {}),
    ...(effort || existingMeta?.effort ? { effort: effort || existingMeta.effort } : {}),
    ...(permission || existingMeta?.permission ? { permission: permission || existingMeta.permission } : {}),
    ...(info.labels?.['herdr.space'] || existingMeta?.herdrSpaceId || project?.herdrSpaceId
      ? { herdrSpaceId: info.labels?.['herdr.space'] || existingMeta?.herdrSpaceId || project?.herdrSpaceId }
      : {}),
    ...(info.labels?.['herdr.tab'] || existingMeta?.herdrTabId
      ? { herdrTabId: info.labels?.['herdr.tab'] || existingMeta?.herdrTabId }
      : {}),
    keep: Boolean(info.keep || existingMeta?.keep || info.labels?.['herdr.space'] || project?.herdrSpaceId),
  };
}

/**
 * Build the exact CLI resume argv for Antigravity, Claude Code, or Codex.
 */
export function buildResumeArgv({
  provider,
  sessionId,
  model = '',
  effort = '',
  permission = '',
  config = {},
} = {}) {
  if (!provider || !sessionId || !UUID_RE.test(String(sessionId))) return null;
  const presets = config?.spawnPresets || {};

  if (provider === 'agy') {
    const presetCmd = Array.isArray(presets.agy?.cmd) && presets.agy.cmd.length > 0 ? presets.agy.cmd : ['agy', '--dangerously-skip-permissions'];
    const bin = presetCmd[0];
    const argv = [bin];
    if (permission === 'bypass' || (!permission && presetCmd.includes('--dangerously-skip-permissions'))) {
      argv.push('--dangerously-skip-permissions');
    } else if (permission && permission !== 'default') {
      argv.push('--permission-mode', permission);
    }
    if (model) argv.push('--model', model);
    argv.push('--resume', sessionId);
    return argv;
  }

  if (provider === 'claude') {
    const presetCmd = Array.isArray(presets.claude?.cmd) && presets.claude.cmd.length > 0 ? presets.claude.cmd : ['claude', '--dangerously-skip-permissions'];
    const bin = presetCmd[0];
    const argv = [bin];
    if (permission === 'bypass' || (!permission && presetCmd.includes('--dangerously-skip-permissions'))) {
      argv.push('--dangerously-skip-permissions');
    } else if (permission && permission !== 'default') {
      argv.push('--permission-mode', permission);
    }
    if (model) argv.push('--model', model);
    if (effort) argv.push('--effort', effort);
    argv.push('--resume', sessionId);
    return argv;
  }

  if (provider === 'codex') {
    const presetCmd = Array.isArray(presets.codex?.cmd) && presets.codex.cmd.length > 0 ? presets.codex.cmd : ['codex'];
    const bin = presetCmd[0];
    const argv = [bin, 'resume', sessionId];
    if (model) argv.push('-m', model);
    if (permission === 'bypass') {
      argv.push('--dangerously-bypass-approvals-and-sandbox');
    }
    return argv;
  }

  return null;
}

async function resolveRecoverySpec({ target, info, project, watermarkStore, agyBrainRoot, codexSessionsRoot }) {
  const wm = await watermarkStore?.read(target).catch(() => null);
  const meta = wm?.resumeMeta && typeof wm.resumeMeta === 'object' ? wm.resumeMeta : null;
  const wmTranscriptPath = String(wm?.transcriptPath || '').trim();

  let provider =
    meta?.provider ||
    (detectProviderFromInfo(info) !== 'unknown' ? detectProviderFromInfo(info) : '') ||
    (inferProviderFromTranscriptPath(wmTranscriptPath) !== 'unknown'
      ? inferProviderFromTranscriptPath(wmTranscriptPath)
      : '');

  let sessionId =
    meta?.sessionId ||
    extractSessionIdFromTranscriptPath(wmTranscriptPath) ||
    (provider === 'agy' ? extractAgySessionId(info) : null) ||
    (provider === 'claude' ? extractClaudeSessionId(info) : null) ||
    (provider === 'codex' ? extractCodexResumeIdFromArgv(info) : null) ||
    extractAgySessionId(info) ||
    extractClaudeSessionId(info) ||
    extractCodexResumeIdFromArgv(info) ||
    null;

  // Fallback for pre-existing sessions that never saved a watermark (e.g. `-i` initial prompt sessions)
  if (!sessionId && provider === 'agy') {
    const foundPath = await resolveAgyTranscriptPathForTurn(info, {
      ...(agyBrainRoot ? { brainRoot: agyBrainRoot } : {}),
    }).catch(() => null);
    if (foundPath) {
      sessionId = extractSessionIdFromTranscriptPath(foundPath);
    }
  } else if (!sessionId && provider === 'codex') {
    const foundPath = await resolveCodexTranscriptPathForTurn(info, {
      ...(codexSessionsRoot ? { sessionsRoot: codexSessionsRoot } : {}),
    }).catch(() => null);
    if (foundPath) {
      sessionId = extractSessionIdFromTranscriptPath(foundPath);
    }
  }

  if (!provider && sessionId) {
    provider = inferProviderFromTranscriptPath(wmTranscriptPath);
  }

  const argvFlags = extractFlagsFromArgv(info);
  const home = homedir();
  const rawCwd = String(info?.foreground?.cwd || info?.cwd || '').trim();
  const cwd =
    meta?.cwd ||
    (rawCwd && (rawCwd !== home || !project?.repoPath) ? rawCwd : '') ||
    project?.repoPath ||
    rawCwd ||
    '';

  return {
    provider: provider || 'unknown',
    sessionId,
    cwd,
    model: meta?.model || argvFlags.model || '',
    effort: meta?.effort || argvFlags.effort || '',
    permission: meta?.permission || argvFlags.permission || '',
    herdrSpaceId: info?.labels?.['herdr.space'] || meta?.herdrSpaceId || project?.herdrSpaceId || '',
    herdrTabId: info?.labels?.['herdr.tab'] || meta?.herdrTabId || '',
    keep: Boolean(info?.keep || meta?.keep || info?.labels?.['herdr.space'] || project?.herdrSpaceId),
    kylonRoom: info?.labels?.kylon_room || project?.roomId || '',
    kylonThread: info?.labels?.kylon_thread || '',
  };
}

async function waitForRecoveredAgentBoot(hc, target, { timeoutMs = 12000, pollMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastInfo = null;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    try {
      lastInfo = await hc.get(target);
    } catch {
      continue;
    }
    if (!lastInfo) continue;
    if (lastInfo.state === 'finished' || lastInfo.state === 'exited') {
      return { booted: false, info: lastInfo };
    }
    if (
      lastInfo.state === 'live' &&
      lastInfo.status?.app &&
      lastInfo.status?.state !== 'working'
    ) {
      return { booted: true, info: lastInfo };
    }
  }
  return {
    booted: Boolean(lastInfo?.state === 'live' && lastInfo?.status?.app),
    info: lastInfo,
  };
}

/**
 * Automatically recover a Chief session after a host/daemon reboot:
 * - Bare shell (`keep: true` slot respawned as `zsh`/`bash`): runs `cd <cwd> && exec <resume argv>`
 *   inside the existing slot, preserving terminal address and Herdr Space/Tab.
 * - `stopped_by_restart`: removes the finished slot and respawns the exact named slot with `--resume <uuid>`.
 *
 * Safety invariant: NEVER silently types user prose into a bare shell or spawns a blank session when
 * no valid resume UUID exists — returns `{ recovered: false, message }` so the caller aborts cleanly.
 */
export async function attemptRestartRecovery({
  target,
  info,
  missingSlot = false,
  route = null,
  project = null,
  config = {},
  hc,
  watermarkStore = null,
  logger = () => {},
  bootTimeoutMs = 12000,
  bootPollMs = 500,
  agyBrainRoot,
  codexSessionsRoot,
} = {}) {
  if (!missingSlot && !needsRestartRecovery(info)) {
    return { recovered: false, notNeeded: true, info };
  }
  if (route?.handedOverTo?.threadRootId) {
    return { recovered: false, reason: 'handed_over', info };
  }

  const spec = await resolveRecoverySpec({
    target,
    info,
    project,
    watermarkStore,
    agyBrainRoot,
    codexSessionsRoot,
  });

  const spawnName = deriveValidHcName({ target, route, info });
  const preferredNames = [...new Set([info?.name, spawnName, target].filter(isValidHcName))];

  // Before respawning a stopped or missing slot, adopt an already-running live session that
  // resumed the exact same session UUID (or durable Chief name in the same cwd) so we never
  // spawn a duplicate instance or fail on an ID-shaped historical target like `t1rw`.
  if (missingSlot || isRestartStoppedSession(info)) {
    const existing = await findExistingLiveResumedSession({
      hc,
      sessionId: spec.sessionId,
      cwd: spec.cwd,
      preferredNames,
    });
    if (existing?.info) {
      const kylonRoom = spec.kylonRoom || route?.match?.roomId || '';
      const kylonThread = spec.kylonThread || route?.match?.threadRootId || '';
      if (typeof hc.setLabels === 'function' && (kylonRoom || kylonThread)) {
        await hc
          .setLabels(existing.adoptedTarget, {
            ...(kylonRoom ? { kylon_room: kylonRoom } : {}),
            ...(kylonThread ? { kylon_thread: kylonThread } : {}),
          })
          .catch(() => {});
      }
      logger(
        `auto-recovery adopted live session target=${target} -> ${existing.adoptedTarget} match=${existing.matchReason} provider=${detectProviderFromInfo(existing.info)}`
      );
      return {
        recovered: true,
        mode: 'adopted_live',
        adoptedTarget: existing.adoptedTarget,
        provider: detectProviderFromInfo(existing.info) !== 'unknown' ? detectProviderFromInfo(existing.info) : spec.provider,
        sessionId: spec.sessionId,
        cwd: existing.info?.foreground?.cwd || existing.info?.cwd || spec.cwd,
        info: existing.info,
      };
    }
  }

  const resumeArgv = buildResumeArgv({
    provider: spec.provider,
    sessionId: spec.sessionId,
    model: spec.model,
    effort: spec.effort,
    permission: spec.permission,
    config,
  });

  if (!resumeArgv || !spec.sessionId) {
    const stateDesc = missingSlot
      ? '已不在本机终端列表中'
      : isBareShellSession(info)
        ? '在主机重启后退回为空壳终端（`zsh`）'
        : '在主机重启后已停止（`stopped_by_restart`）';
    return {
      recovered: false,
      reason: 'no_resume_metadata',
      message: `检测到会话 \`${target}\` ${stateDesc}，但未找到可恢复的历史会话 ID，已拦截本次投递以防误写入终端。请在项目房间发 \`!new\` 新建会话，或手动恢复后再发。`,
    };
  }

  const mode = missingSlot
    ? 'respawn_missing'
    : isBareShellSession(info)
      ? 'in_place_shell'
      : 'respawn_stopped';
  const liveTarget = mode === 'in_place_shell' ? target : spawnName;
  logger(
    `auto-recovering target=${target}${liveTarget !== target ? ` -> ${liveTarget}` : ''} mode=${mode} provider=${spec.provider} sessionId=${spec.sessionId} cwd=${spec.cwd || '(default)'}`
  );

  try {
    if (mode === 'in_place_shell') {
      const execCmd = resumeArgv.map(shellQuote).join(' ');
      const fullCmd = spec.cwd
        ? `cd ${shellQuote(spec.cwd)} && exec ${execCmd}`
        : `exec ${execCmd}`;
      await hc.send(target, fullCmd);
    } else {
      if (!missingSlot && spawnName === target && typeof hc.rm === 'function') {
        await hc.rm(target).catch(() => {});
      }
      const labels = {
        ...(spec.kylonRoom || route?.match?.roomId ? { kylon_room: spec.kylonRoom || route.match.roomId } : {}),
        ...(spec.kylonThread || route?.match?.threadRootId ? { kylon_thread: spec.kylonThread || route.match.threadRootId } : {}),
        ...(spec.herdrSpaceId ? { 'herdr.space': spec.herdrSpaceId } : {}),
        ...(spec.herdrTabId ? { 'herdr.tab': spec.herdrTabId } : {}),
      };
      await hc.run({
        name: spawnName,
        cwd: spec.cwd || undefined,
        argv: resumeArgv,
        labels,
        noParent: true,
        bg: true,
        keep: spec.keep,
      });
      if (!missingSlot && spawnName !== target && typeof hc.rm === 'function') {
        await hc.rm(target).catch(() => {});
      }
    }
  } catch (err) {
    logger(`auto-recovery launch failed target=${target}: ${err.message}`);
    return {
      recovered: false,
      reason: 'launch_failed',
      message: `检测到会话 \`${target}\` 在主机重启后需要恢复，但自动拉起失败（${err.message}），未投递你的消息。`,
    };
  }

  const { booted, info: freshInfo } = await waitForRecoveredAgentBoot(hc, liveTarget, {
    timeoutMs: bootTimeoutMs,
    pollMs: bootPollMs,
  });

  if (!booted || !freshInfo || isBareShellSession(freshInfo)) {
    logger(`auto-recovery boot did not settle target=${liveTarget} state=${freshInfo?.state || 'unknown'} app=${freshInfo?.status?.app || 'none'}`);
    return {
      recovered: false,
      reason: 'boot_timeout',
      message: `已尝试自动恢复重启前的会话 \`${liveTarget}\`（\`${spec.provider}\` / \`${spec.sessionId.slice(0, 8)}\`），但等待超时仍未就绪，暂未投递你的消息。稍候几秒再发或发 \`!screen\` 检查终端状态。`,
    };
  }

  // Dismiss optional post-update modal banner (e.g. Antigravity "esc to dismiss") if present
  if (typeof hc.read === 'function' && typeof hc.keys === 'function') {
    try {
      const snap = await hc.read(liveTarget, 15);
      if (/esc to dismiss/i.test(snap?.text || '')) {
        await hc.keys(liveTarget, ['esc']).catch(() => {});
        await sleep(300);
      }
    } catch {
      // Non-fatal
    }
  }

  logger(`auto-recovery succeeded target=${liveTarget} provider=${spec.provider} app=${freshInfo.status?.app}`);
  return {
    recovered: true,
    mode,
    ...(liveTarget !== target ? { adoptedTarget: liveTarget } : {}),
    provider: spec.provider,
    sessionId: spec.sessionId,
    cwd: spec.cwd,
    info: freshInfo,
  };
}
