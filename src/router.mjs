import { randomUUID, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  extractNewReply,
  extractLatestTurnReply,
  hasActiveForegroundSpinner,
  isForegroundPromptIdle,
} from './reply-extractor.mjs';
import { readNativeTurnReplyWithMeta } from './native-transcript.mjs';
import {
  needsRestartRecovery,
  attemptRestartRecovery,
  captureResumeMeta,
} from './session-recovery.mjs';
import { createTurnStateStore } from './turn-state.mjs';
import { createWatchStore } from './watch-store.mjs';
import { createWatermarkStore, getKnownTranscriptPath } from './watermark-store.mjs';
import { extractRichUiDirectives } from './ui-cards.mjs';
import {
  upsertRoute,
  removeThreadRoute,
  findRouteForTarget,
  listRoomThreadRoutes,
  markRouteHandedOver,
  updateRouteSwitchState,
  clearRoutePendingHandoff,
  resolveProject,
  resolveProjectByCwd,
} from './config.mjs';
import { formatThreadLink } from './kylon-threads.mjs';
import { buildBlockedDialogPayload, isPassiveBlockedStatus } from './blocked-dialog.mjs';
import {
  isMedia400ErrorText,
  recordMedia400Observation,
  buildMediaRewindCardPayload,
} from './media-400-recovery.mjs';
import {
  detectProviderFromInfo,
  buildContextHandoffPack,
  formatLazyHandoffPrompt,
  checkSessionBusyForSwitch,
  DEFAULT_HANDOFF_DIR,
} from './context-handoff.mjs';

const defaultStateStore = createTurnStateStore();
const defaultWatchStore = createWatchStore();
const defaultWatermarkStore = createWatermarkStore();
const VALID_SESSION_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * Derive a short, scannable session tag (e.g. `chief3`, `t59`, or `ui-ux (t59)`).
 */
export function getSessionTag(route) {
  if (!route?.target) return '';
  const target = String(route.target).trim();
  const title = String(route.title || '').trim();
  // For unnamed terminal addresses like `t59`, include readable title if set
  if (/^t[0-9a-z]{1,6}$/i.test(target) && title && title !== target && !title.startsWith(target)) {
    const shortTitle = title.split(/\s+[—-]\s+/)[0].trim().slice(0, 28);
    if (shortTitle) return `${shortTitle} · ${target}`;
  }
  return target;
}

/**
 * Prepend a consistent `` `[<tag>]` `` marker to Chief replies so multi-thread feeds and
 * mobile notifications always identify which local session answered.
 */
export function formatTaggedReply(text, route) {
  const body = String(text || '').trim();
  if (!body) return body;
  const tag = getSessionTag(route);
  if (!tag) return body;
  const alreadyTagged =
    body.startsWith(`\`[${tag}]\``) ||
    body.startsWith(`[${tag}]`);
  if (alreadyTagged) return body;
  return body.includes('\n') ? `\`[${tag}]\`\n${body}` : `\`[${tag}]\` ${body}`;
}

function pathMatchesRepo(cwd, repoPath) {
  if (!cwd || !repoPath) return false;
  const a = String(cwd).replace(/\/+$/, '');
  const b = String(repoPath).replace(/\/+$/, '');
  return a === b || a.startsWith(`${b}/`);
}

function getLiveTerminalForTarget(terminals, target) {
  return (terminals || []).find(
    (t) => t?.state === 'live' && (t.name === target || t.address === target)
  );
}

function getUnboundLiveRepoTerminals({ terminals, activeRoutes, project }) {
  const boundKeys = new Set();
  for (const r of activeRoutes) {
    if (r.target) boundKeys.add(r.target);
    const live = getLiveTerminalForTarget(terminals, r.target);
    if (live?.address) boundKeys.add(live.address);
    if (live?.name) boundKeys.add(live.name);
  }
  return (terminals || []).filter((t) => {
    if (t?.state !== 'live') return false;
    if (project?.repoPath && !pathMatchesRepo(t.cwd, project.repoPath)) return false;
    if (t.name && boundKeys.has(t.name)) return false;
    if (t.address && boundKeys.has(t.address)) return false;
    return Boolean(t.name || t.address);
  });
}

const PROVIDER_DISPLAY = {
  agy: { label: 'Antigravity (Gemini)', desc: '使用 Gemini / Antigravity' },
  claude: { label: 'Claude Code', desc: '使用 Claude Code' },
  codex: { label: 'Codex', desc: '使用 OpenAI Codex' },
};

const DEFAULT_PROVIDER_CATALOG = {
  agy: {
    defaultModel: 'gemini-4-neon',
    defaultModelLabel: 'Gemini 4 Neon',
    defaultEffort: 'high',
    models: [
      {
        value: 'gemini-4-neon',
        label: 'Gemini 4 Neon（默认）',
        description: '主力旗舰，均衡速度与深度',
        effortVariants: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      },
      {
        value: 'gemini-4-carbon',
        label: 'Gemini 4 Carbon',
        description: '轻量高速，适合常规排查与改代码',
        effortVariants: ['low', 'medium', 'high'],
        defaultEffort: 'high',
      },
      {
        value: 'gemini-4-hydrogen',
        label: 'Gemini 4 Hydrogen',
        description: '深度推理与疑难架构排查',
        effortVariants: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      },
      {
        value: 'gemini-pro-orchestrator-neon',
        label: 'Orchestrator (Neon)',
        description: '多线编排专用模型',
        effortVariants: [],
      },
    ],
    efforts: [
      { value: 'default', label: '保持默认强度（high）' },
      { value: 'low', label: 'low（快速轻思考）' },
      { value: 'medium', label: 'medium（均衡）' },
      { value: 'high', label: 'high（深度思考）' },
      { value: 'xhigh', label: 'xhigh（超高强度）' },
    ],
  },
  claude: {
    defaultModel: 'opus',
    defaultModelLabel: 'Claude Opus 5.6 / opus',
    defaultEffort: 'high',
    models: [
      {
        value: 'opus',
        label: 'Claude Opus（最新 5.6，默认）',
        description: '通过 opus 别名自动跟随最新旗舰，日常开发与深度排障首选',
      },
      {
        value: 'claude-opus-5-5',
        label: 'Claude Opus 5.5',
        description: '前代旗舰备选，需要锁定 5.5 时选用',
      },
      {
        value: 'claude-fable-5-2',
        label: 'Claude Fable 5.2',
        description: '长程复杂架构与大型改造',
      },
      {
        value: 'claude-sonnet-5-5',
        label: 'Claude Sonnet 5.5',
        description: '高速均衡，轻量任务省额度',
      },
    ],
    efforts: [
      { value: 'default', label: '保持默认强度（high）' },
      { value: 'low', label: 'low（快速轻思考）' },
      { value: 'medium', label: 'medium（均衡）' },
      { value: 'high', label: 'high（深度思考）' },
      { value: 'xhigh', label: 'xhigh（超高强度）' },
      { value: 'max', label: 'max（最大思考预算）' },
    ],
  },
  codex: {
    defaultModel: 'gpt-6.3-astra',
    defaultModelLabel: 'GPT-6.3-Astra',
    defaultEffort: 'high',
    models: [
      {
        value: 'gpt-6.3-astra',
        label: 'GPT-6.3-Astra（默认）',
        description: '最新主力编码模型',
      },
      {
        value: 'gpt-6.2-sol',
        label: 'GPT-6.2-Sol',
        description: '高速响应，快速迭代',
      },
      {
        value: 'gpt-6.2-astra',
        label: 'GPT-6.2-Astra',
        description: '前代稳定主力',
      },
      {
        value: 'gpt-6.1-terra',
        label: 'GPT-6.1-Terra',
        description: '大任务稳定版',
      },
      {
        value: 'gpt-6.1-sol',
        label: 'GPT-6.1-Sol',
        description: '轻量快速版',
      },
    ],
    efforts: [
      { value: 'default', label: '保持默认强度（high）' },
      { value: 'low', label: 'low（快速轻思考）' },
      { value: 'medium', label: 'medium（均衡）' },
      { value: 'high', label: 'high（深度思考）' },
      { value: 'xhigh', label: 'xhigh（超高强度）' },
    ],
  },
};

const EFFORT_OPTIONS = [
  { value: 'default', label: '保持模型默认强度' },
  { value: 'low', label: 'low（快速轻思考）' },
  { value: 'medium', label: 'medium（均衡）' },
  { value: 'high', label: 'high（深度思考）' },
  { value: 'xhigh', label: 'xhigh（超高强度）' },
  { value: 'max', label: 'max（最大思考预算）' },
];

const PERM_OPTIONS = [
  { value: 'default', label: '保持预设默认（Claude / Gemini 默认免确认）' },
  { value: 'bypass', label: 'bypass（免确认，跳过权限弹窗）' },
  { value: 'auto', label: 'auto（自动安全策略）' },
  { value: 'edits', label: 'edits（自动改文件，命令需确认）' },
  { value: 'plan', label: 'plan（只读规划，不改文件）' },
  { value: 'ask', label: 'ask（逐项弹窗确认）' },
];

function getProviderCatalog(providerKey, config = {}) {
  const key = normalizeProviderAlias(providerKey) || String(providerKey || '').toLowerCase();
  const base = DEFAULT_PROVIDER_CATALOG[key] || {
    defaultModel: '',
    defaultModelLabel: '',
    defaultEffort: '',
    models: [],
    efforts: EFFORT_OPTIONS,
  };
  const preset = config?.spawnPresets?.[providerKey] || config?.spawnPresets?.[key] || {};
  const models = Array.isArray(preset.models) && preset.models.length > 0 ? preset.models : base.models;
  const defaultModel = preset.defaultModel || base.defaultModel || models[0]?.value || '';
  const defaultEntry = models.find((m) => m.value === defaultModel) || models[0];
  const defaultModelLabel =
    preset.defaultModelLabel ||
    base.defaultModelLabel ||
    String(defaultEntry?.label || defaultModel).replace(/（默认）$/, '');
  const efforts = Array.isArray(preset.efforts) && preset.efforts.length > 0 ? preset.efforts : base.efforts;
  const defaultEffort = preset.defaultEffort || base.defaultEffort || '';
  return {
    providerKey: key,
    defaultModel,
    defaultModelLabel,
    defaultEffort,
    models,
    efforts,
  };
}

/**
 * Automatically normalize arbitrary user-typed session names (uppercase, spaces,
 * punctuation, or Chinese labels) into a valid `hc` slug (`^[a-z0-9][a-z0-9_-]{0,31}$`).
 * Returns `''` when no ASCII slug characters exist so callers can auto-number cleanly.
 */
export function normalizeSessionName(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const slug = text
    .toLowerCase()
    .replace(/[\s/\\.:—–+,]+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/[-_]{2,}/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-_]+$/, '')
    .slice(0, 32);
  return VALID_SESSION_NAME_RE.test(slug) ? slug : '';
}

async function allocateAvailableSessionName({ baseSlug, hc, config, allowSuffixOnCollision = false }) {
  const used = new Set();
  for (const r of config?.routes || []) {
    if (r?.target) used.add(String(r.target).toLowerCase());
  }
  if (typeof hc?.list === 'function') {
    try {
      const terms = await hc.list();
      for (const t of terms || []) {
        if (t?.name) used.add(String(t.name).toLowerCase());
      }
    } catch {
      // fall back to individual `hc.get` checks below
    }
  }

  const isTaken = async (candidate) => {
    if (used.has(candidate.toLowerCase())) {
      if (typeof hc?.get === 'function') {
        try {
          const info = await hc.get(candidate);
          return info?.state === 'live';
        } catch {
          return false;
        }
      }
      return true;
    }
    if (typeof hc?.get === 'function') {
      try {
        const info = await hc.get(candidate);
        return info?.state === 'live';
      } catch {
        return false;
      }
    }
    return false;
  };

  if (baseSlug) {
    if (!(await isTaken(baseSlug))) return { name: baseSlug, collided: false };
    if (!allowSuffixOnCollision) return { name: baseSlug, collided: true };
    const stem = baseSlug.slice(0, 28).replace(/[-_]+$/, '');
    for (let n = 2; n <= 99; n++) {
      const candidate = `${stem}-${n}`;
      if (!(await isTaken(candidate))) return { name: candidate, collided: false };
    }
    return { name: `${stem.slice(0, 24)}-${Date.now().toString(36).slice(-4)}`, collided: false };
  }

  // Auto-number `chief<N>` starting above the highest existing `chief<N>`
  let maxChief = 0;
  for (const name of used) {
    const m = name.match(/^chief(\d+)$/);
    if (m) maxChief = Math.max(maxChief, Number(m[1]));
  }
  for (let n = Math.max(1, maxChief + 1); n <= maxChief + 50; n++) {
    const candidate = `chief${n}`;
    if (!(await isTaken(candidate))) return { name: candidate, collided: false };
  }
  return { name: `chief-${Date.now().toString(36).slice(-4)}`, collided: false };
}

function resolveLaunchModelAndEffort({ toProvider, model = '', effort = '', config = {}, useDefaultModel = false }) {
  const catalog = getProviderCatalog(toProvider, config);
  const cleanEffort = effort && effort !== 'default' ? String(effort).trim().toLowerCase() : '';
  let chosenModel = String(model || '').trim();
  if (!chosenModel && useDefaultModel && catalog.defaultModel) {
    chosenModel = catalog.defaultModel;
  }

  // Antigravity (`agy`) encodes effort directly in the model slug (e.g. `gemini-4-neon-xhigh`).
  if (toProvider === 'agy' && chosenModel) {
    const familyEntry = catalog.models.find(
      (m) => m.value === chosenModel && Array.isArray(m.effortVariants) && m.effortVariants.length > 0
    );
    if (familyEntry) {
      let eff = cleanEffort || familyEntry.defaultEffort || catalog.defaultEffort || 'high';
      if (!familyEntry.effortVariants.includes(eff)) {
        // Clamp unsupported effort (e.g. `max` on Neon -> `xhigh`, `xhigh`/`max` on Carbon -> `high`)
        if (eff === 'max' && familyEntry.effortVariants.includes('xhigh')) eff = 'xhigh';
        else if ((eff === 'max' || eff === 'xhigh') && familyEntry.effortVariants.includes('high')) eff = 'high';
        else eff = familyEntry.defaultEffort || familyEntry.effortVariants[familyEntry.effortVariants.length - 1];
      }
      return { resolvedModel: `${familyEntry.value}-${eff}`, resolvedEffort: '' };
    }
    // If model already encodes its own effort suffix (e.g. `gemini-4-neon-xhigh`) or fixed orchestrator slug
    if (/(?:-(?:low|medium|high|xhigh))$|^gemini-pro-orchestrator/.test(chosenModel)) {
      return { resolvedModel: chosenModel, resolvedEffort: '' };
    }
  }

  return { resolvedModel: chosenModel, resolvedEffort: cleanEffort };
}

function buildProviderNewModalFields({ prefix, providerKey, config = {} }) {
  const catalog = getProviderCatalog(providerKey, config);
  const fields = [];
  if (catalog.models.length >= 2) {
    fields.push({
      type: 'radio_group',
      fieldId: `${prefix}_model`,
      label: `选择模型（不选则默认 ${catalog.defaultModelLabel || catalog.defaultModel}）`,
      options: catalog.models.map((m) => ({
        value: m.value,
        label: m.label,
        ...(m.description ? { description: m.description } : {}),
      })),
    });
  } else {
    fields.push({
      type: 'input',
      fieldId: `${prefix}_model`,
      label: '模型型号（可选，留空用默认）',
      placeholder: catalog.defaultModel || '留空用默认',
      maxLength: 100,
    });
  }

  fields.push(
    {
      type: 'select',
      fieldId: `${prefix}_effort`,
      label: '思考强度（可选，不选则用默认）',
      options: catalog.efforts,
    },
    {
      type: 'select',
      fieldId: `${prefix}_perm`,
      label: '权限模式（可选，不选则保持预设默认）',
      options: PERM_OPTIONS,
    },
    {
      type: 'input',
      fieldId: `${prefix}_name`,
      label: '会话名称（可选，大小写/空格/中文自动整理，留空自动编号）',
      placeholder: '例如 Performance Chief 或 性能优化',
      maxLength: 64,
    }
  );
  return fields;
}

function buildProviderNewModalActions({ actionPrefix = 'new_provider', fieldPrefix = 'new', config = {}, project = null } = {}) {
  const presets = config?.spawnPresets || {};
  const presetKeys = Object.keys(presets).length > 0 ? Object.keys(presets) : ['agy', 'claude', 'codex'];
  const defaultPreset = (project?.defaultPreset || 'agy').toLowerCase();
  const orderedKeys = [
    ...presetKeys.filter((k) => k === defaultPreset),
    ...presetKeys.filter((k) => k !== defaultPreset),
  ].slice(0, 3);
  const roomLabel = project?.roomName || '本项目';

  return orderedKeys.map((key, idx) => {
    const meta = PROVIDER_DISPLAY[key] || {
      label: presets[key]?.label || key,
      desc: `使用 ${presets[key]?.label || key}`,
    };
    const catalog = getProviderCatalog(key, config);
    const defaultLabel = catalog.defaultModelLabel || catalog.defaultModel || '默认模型';
    const isPrimary = idx === 0;
    return {
      type: 'button',
      actionId: `${actionPrefix}_${key}`,
      label: meta.label,
      style: isPrimary ? 'primary' : 'secondary',
      ...(isPrimary ? { description: `默认 ${defaultLabel}，点开即选型号与参数` } : {}),
      input: {
        presentation: 'modal',
        title: `在 ${roomLabel} 新建 ${meta.label}`,
        description: `按顺序选择模型（默认 ${defaultLabel}）、思考强度、权限与可选名称；建好专属线程后直接进线程发第一个任务。`,
        submitLabel: '确认新建并启动',
        fields: buildProviderNewModalFields({ prefix: `${fieldPrefix}_${key}`, providerKey: key, config }),
      },
    };
  });
}

export function buildNewSessionCardSpec({ project = null, config = {} } = {}) {
  const roomLabel = project?.roomName || '本项目';
  const actions = buildProviderNewModalActions({
    actionPrefix: 'new_provider',
    fieldPrefix: 'new',
    config,
    project,
  });
  const lead = `在 ${roomLabel} 新建本机 Chief 会话：先选择模型平台，点开即按顺序选模型、思考强度、权限与可选名称，建好后直接进专属线程发第一个任务（随时可操作，未提交前不会改动任何本机会话）。`;
  const blocks = [{ type: 'markdown', content: lead }];
  const fallbackText =
    `在 ${roomLabel} 新建本机 Chief 会话：先选平台（${actions.map((a) => a.label).join(' / ')}），` +
    '点开后按顺序选择该平台的专属模型、思考强度、权限模式与可选名称，建好后进线程发首个任务。';
  return { blocks, actions, fallbackText };
}

function buildAttachSessionCard(unboundLive, roomName, { config = {}, project = null } = {}) {
  const canSpawn = Boolean(project?.repoPath);

  if (!Array.isArray(unboundLive) || unboundLive.length === 0) {
    if (!canSpawn) return null;
    const providerActions = buildProviderNewModalActions({
      actionPrefix: 'lobby_provider',
      fieldPrefix: 'lobby',
      config,
      project,
    });
    return {
      question: `项目大厅快捷入口（${roomName || '本房间'}）：随时可点选下方平台新建本机 Chief 并自动开专属 Thread，未提交前不会改动任何本机会话。`,
      actions: providerActions,
      fallbackText: `项目大厅快捷入口（${roomName || '本房间'}）：点选平台（${providerActions.map((a) => a.label).join(' / ')}）直接新建 Chief 并自动开专属线程。`,
    };
  }

  if (unboundLive.length === 1) {
    const t = unboundLive[0];
    const key = t.name || t.address;
    const label = t.name ? `${t.name}（${t.agent || 'agent'}）` : `${t.where || t.address}（${t.address} · ${t.agent || 'agent'}）`;
    const actions = [
      {
        actionId: `open_session_direct:${key}`,
        label: `挂载 ${label} 并开新 Thread`,
        style: 'primary',
        description: '直接接管这个已运行的本机会话',
      },
    ];
    if (canSpawn) {
      actions.push({ actionId: 'lobby_open_new_picker', label: '新建 Chief', style: 'secondary' });
    }
    actions.push({ actionId: 'open_session_cancel', label: '暂不挂载', style: 'secondary' });
    return {
      question: `本仓库发现 1 个尚未挂载到 ${roomName || '本房间'} 的在线会话：\`${key}\`。随时可挂载或新建 Chief，未提交前不会改动任何本机会话。`,
      actions,
    };
  }

  const actions = [
    { actionId: 'open_session_confirm', label: '挂载并开新 Thread', style: 'primary' },
  ];
  if (canSpawn) {
    actions.push({ actionId: 'lobby_open_new_picker', label: '新建 Chief', style: 'secondary' });
  }
  actions.push({ actionId: 'open_session_cancel', label: '暂不挂载', style: 'secondary' });

  return {
    question: `选择要挂载到 ${roomName || '本房间'} 的本机会话，或直接点「新建 Chief」拉起新会话；随时可操作，未提交前不会改动任何本机会话。`,
    fieldId: 'open_session_target',
    fieldLabel: '选择未挂载的本机会话',
    options: unboundLive.slice(0, 15).map((t) => {
      const key = t.name || t.address;
      const title = t.name ? t.name : `${t.where || t.address} (${t.address})`;
      const desc = [t.agent || 'agent', t.where && t.name ? t.where : '', `状态: ${t.status || 'live'}`]
        .filter(Boolean)
        .join(' · ');
      return { label: title, value: key, description: desc };
    }),
    actions,
  };
}

export function isPromptAttachEnabled(project) {
  return Boolean(
    project &&
      project.repoPath &&
      !project.autoAttachNamedSessions &&
      project.promptAttachNewSessions !== false
  );
}

/**
 * Snapshot live named terminal keys (address + name) currently in a project repo before a turn starts.
 */
export async function snapshotProjectTopLevelSessions({ hc, project }) {
  const keys = new Set();
  if (!hc || typeof hc.list !== 'function' || !project?.repoPath) return keys;
  let terminals;
  try {
    terminals = await hc.list();
  } catch {
    return keys;
  }
  const repoPrefix = String(project.repoPath).replace(/\/+$/, '');
  for (const term of terminals || []) {
    if (!term || term.state !== 'live') continue;
    const cwd = String(term.cwd || '').replace(/\/+$/, '');
    if (cwd !== repoPrefix && !cwd.startsWith(`${repoPrefix}/`)) continue;
    if (term.address) keys.add(term.address);
    if (term.name) keys.add(term.name);
  }
  return keys;
}

/**
 * Detect newly spawned live, named, top-level (`parent == null`), unbound sessions inside a
 * project repo so the router can offer a 1-tap mount card right below the Chief's reply
 * without requiring the Chief to know any Kylon skill or silently cluttering the room.
 */
export async function findNewUnboundTopLevelSessions({
  hc,
  project,
  config,
  knownKeys = new Set(),
  excludeTargets = new Set(),
  markPrompted = true,
}) {
  if (!hc || typeof hc.list !== 'function' || !project?.repoPath) return [];
  let terminals;
  try {
    terminals = await hc.list();
  } catch {
    return [];
  }

  const discovered = [];
  for (const term of terminals || []) {
    if (!term?.name || term.state !== 'live') continue;
    if (term.address && knownKeys.has(term.address)) continue;
    if (knownKeys.has(term.name)) continue;
    if (excludeTargets.has(term.name) || (term.address && excludeTargets.has(term.address))) continue;

    const matchedProject = resolveProjectByCwd(config, term.cwd);
    if (!matchedProject || matchedProject.roomId !== project.roomId) continue;

    if (
      findRouteForTarget(config, {
        roomId: project.roomId,
        roomName: project.roomName,
        target: term.name,
      }) ||
      (term.address &&
        findRouteForTarget(config, {
          roomId: project.roomId,
          roomName: project.roomName,
          target: term.address,
        }))
    ) {
      continue;
    }

    let info = null;
    if (typeof hc.get === 'function') {
      try {
        info = await hc.get(term.name);
      } catch {
        continue;
      }
      if (!info || info.state !== 'live') continue;
      if (info.parent !== null && info.parent !== undefined) continue;
      if (
        info.labels?.kylon_thread ||
        info.labels?.kylon_bind ||
        info.labels?.kylon_origin === 'kylon_new' ||
        info.labels?.kylon_mount_prompted
      ) {
        continue;
      }
    } else if (term.parent !== null && term.parent !== undefined) {
      continue;
    }

    discovered.push({
      name: term.name,
      address: term.address || '',
      agent: term.agent || info?.status?.app || info?.foreground?.name || 'agent',
      where: term.where || '',
      status: term.status || info?.status?.state || 'live',
    });

    if (markPrompted && typeof hc.setLabels === 'function') {
      await hc.setLabels(term.name, { kylon_mount_prompted: '1' }).catch(() => {});
    }
  }

  return discovered;
}

/**
 * Build a compact 1-tap mount card attached below a Chief reply when a new live top-level
 * named session appears in the repo. If the user ignores it, the room stays completely clean.
 */
export function buildQuickMountCardSpec(newSessions, { roomName = '' } = {}) {
  const list = Array.isArray(newSessions) ? newSessions.filter((s) => s?.name || s?.address) : [];
  if (list.length === 0) return null;
  const roomLabel = roomName || '本房间';

  if (list.length === 1) {
    const s = list[0];
    const key = s.name || s.address;
    return {
      question: `本轮新检测到 1 个运行中的本机命名会话：\`${key}\`（${s.agent || 'agent'}）。如要把它挂为 ${roomLabel} 的独立线程请点击下方按钮；如果是临时帮手，忽略即可，不会改动房间或会话。`,
      fallbackText: `检测到新的运行中本机命名会话 ${key}（${s.agent || 'agent'}），可一键挂载为 ${roomLabel} 独立线程或忽略。`,
      actions: [
        {
          actionId: `open_session_direct:${key}`,
          label: `挂载 ${key} 为独立线程`,
          style: 'primary',
          description: '在房间里为该会话新建专属线程并归位空间',
        },
        {
          actionId: 'open_session_cancel',
          label: '忽略（临时帮手）',
          style: 'secondary',
        },
      ],
    };
  }

  return {
    question: `本轮新检测到 ${list.length} 个运行中的本机命名会话。如需将其中一个挂为 ${roomLabel} 的独立线程请选择后提交；不操作则保持房间干净。`,
    fallbackText: `检测到 ${list.length} 个新的运行中本机命名会话（${list.map((s) => s.name || s.address).join('、')}），可选择挂载为独立线程或忽略。`,
    fieldId: 'open_session_target',
    fieldLabel: '选择要挂载的本机命名会话',
    options: list.slice(0, 15).map((s) => {
      const key = s.name || s.address;
      const desc = [s.agent || 'agent', s.where || '', `状态: ${s.status || 'live'}`].filter(Boolean).join(' · ');
      return { label: key, value: key, description: desc };
    }),
    actions: [
      {
        actionId: 'open_session_confirm',
        label: '挂载所选会话为独立线程',
        style: 'primary',
      },
      {
        actionId: 'open_session_cancel',
        label: '忽略（临时帮手）',
        style: 'secondary',
      },
    ],
  };
}

async function openOrReuseSessionThread({ targetArg, customTitle, config, project, hc, parsed, threadsClient }) {
  if (!parsed?.roomId) {
    return '未识别到当前房间 ID，无法创建会话线程。';
  }

  let info;
  try {
    info = await hc.get(targetArg);
  } catch {
    return `本机 herdr-core 中未找到名为或地址为 \`${targetArg}\` 的会话（发 \`!status\` 查看可用会话）。`;
  }
  if (info.state !== 'live') {
    return `会话 \`${targetArg}\` 当前不是运行状态（state=${info.state}），未创建线程。`;
  }

  const canonicalTarget = info.name || info.address || targetArg;
  const existing =
    findRouteForTarget(config, { roomId: parsed.roomId, roomName: parsed.roomName, target: canonicalTarget }) ||
    (info.address && info.address !== canonicalTarget
      ? findRouteForTarget(config, { roomId: parsed.roomId, roomName: parsed.roomName, target: info.address })
      : null);

  if (existing?.match?.threadRootId && !existing.handedOverTo) {
    const link = formatThreadLink({
      workspaceId: parsed.workspaceId,
      roomId: parsed.roomId,
      threadRootId: existing.match.threadRootId,
      label: existing.title || canonicalTarget,
    });
    return `会话 \`${canonicalTarget}\` 已有专属线程：${link}，直接点进去对话即可。`;
  }

  if (!threadsClient) {
    return '当前环境未启用线程创建器，请在目标 Thread 内使用 `!bind`。';
  }

  const defaultBaseTitle = info.name
    ? `${info.name}${project?.roomName ? ` — ${project.roomName}` : ''}`
    : `${info.where || info.address} (${info.address})`;
  const displayTitle = customTitle || defaultBaseTitle;

  const created = await threadsClient.createSessionThread({
    workspaceId: parsed.workspaceId,
    roomId: parsed.roomId,
    target: canonicalTarget,
    title: displayTitle,
    agentName: info.status?.app || info.foreground?.name || '',
    cwd: info.cwd || '',
    participants: parsed.authorId ? [parsed.authorId] : [],
  });

  await upsertRoute(config.configPath, {
    roomId: parsed.roomId,
    roomName: parsed.roomName || project?.roomName,
    threadRootId: created.threadRootId,
    target: canonicalTarget,
    title: created.title,
    description: `Session thread for ${canonicalTarget}`,
  });

  const herdrSpaceId = String(project?.herdrSpaceId || '').trim();
  const needsHerdrPlacement = Boolean(herdrSpaceId && !info.labels?.['herdr.space']);
  const herdrTabId = needsHerdrPlacement ? makeHerdrTabId() : '';

  if (typeof hc.setLabels === 'function') {
    await hc
      .setLabels(canonicalTarget, {
        kylon_room: parsed.roomId,
        kylon_thread: created.threadRootId,
        ...(needsHerdrPlacement ? { 'herdr.space': herdrSpaceId, 'herdr.tab': herdrTabId } : {}),
      })
      .catch(() => {});
  }

  if (needsHerdrPlacement && herdrTabId && config?.herdrAppBin !== false) {
    await bestEffortRenameHerdrTab(herdrTabId, canonicalTarget, {
      herdrAppBin: config?.herdrAppBin,
      delayMs: 300,
    }).catch(() => false);
  }

  const link = formatThreadLink({
    workspaceId: parsed.workspaceId,
    roomId: parsed.roomId,
    threadRootId: created.threadRootId,
    label: created.title,
  });
  return `已为会话 \`${canonicalTarget}\` 创建专属线程：${link}，直接进入该线程即可 1:1 对话。`;
}

/**
 * Intercept native Kylon UI card submissions from both the Project Lobby attach card and
 * in-thread 1-tap quick-mount cards (`open_session_target="..."` or direct single-session attach button).
 */
export async function handleLobbyCardInteraction(userText, { config, project, hc, parsed, threadsClient }) {
  if (!project) return null;
  const raw = String(userText || '');
  const interactionMatch = raw.match(/Interaction:[\s\S]*/i);
  if (!interactionMatch) return null;
  const interactionText = interactionMatch[0];

  // Defer Lobby "新建 Chief" / provider modal submissions to `handleNewSessionCardInteraction`
  if (
    /lobby_open_new_(?:modal|picker)|lobby_provider_|lobby_(?:new|agy|claude|codex)_(?:name|provider|model|effort|perm|task)\s*=|clicked\s+"?[^"\n]*(?:新建\s*Chief|Antigravity|Claude\s*Code|Codex)/i.test(
      interactionText
    )
  ) {
    return null;
  }

  if (/clicked\s+"?[^"\n]*(?:暂不挂载|忽略（临时帮手）)|open_session_cancel/i.test(interactionText)) {
    return '已忽略，保持房间原样。';
  }

  const radioMatch = interactionText.match(/open_session_target\s*=\s*"([^"]+)"/);
  if (radioMatch?.[1]) {
    return openOrReuseSessionThread({
      targetArg: radioMatch[1].trim(),
      customTitle: '',
      config,
      project,
      hc,
      parsed,
      threadsClient,
    });
  }

  const directMatch = interactionText.match(/open_session_direct:([A-Za-z0-9._-]+)/);
  if (directMatch?.[1]) {
    return openOrReuseSessionThread({
      targetArg: directMatch[1].trim(),
      customTitle: '',
      config,
      project,
      hc,
      parsed,
      threadsClient,
    });
  }

  // Fallback for single-button click text:
  // `User clicked "挂载 <name>（...） 并开新 Thread"` or `User clicked "挂载 <name> 为独立线程"`
  const labelBtnMatch = interactionText.match(/clicked\s+"挂载\s+([^\s（(]+).*?(?:并开新\s*Thread|为独立线程)"/);
  if (labelBtnMatch?.[1]) {
    return openOrReuseSessionThread({
      targetArg: labelBtnMatch[1].trim(),
      customTitle: '',
      config,
      project,
      hc,
      parsed,
      threadsClient,
    });
  }

  return null;
}

/**
 * Render the Project Session Lobby response when someone messages a Project Room's
 * main timeline (which is a Session Directory rather than a single Chief's chat box).
 */
export async function renderProjectLobby({ project, config, hc, parsed }) {
  const roomRoutes = listRoomThreadRoutes(config, {
    roomId: parsed?.roomId || project?.roomId,
    roomName: parsed?.roomName || project?.roomName,
  });

  let terminals = [];
  if (typeof hc?.list === 'function') {
    try {
      terminals = await hc.list();
    } catch {
      terminals = [];
    }
  }

  const activeRoutes = roomRoutes.filter((r) => !r.handedOverTo);
  const archivedRoutes = roomRoutes.filter((r) => Boolean(r.handedOverTo));

  const lines = [
    `当前处于项目会话大厅（${project?.roomName || parsed?.roomName || parsed?.roomId}），每个 \`herdr-core\` 会话对应独立 Thread，主时间线不直接转发普通对话。`,
  ];

  if (activeRoutes.length > 0) {
    lines.push('');
    lines.push('在线会话线程：');
    for (const r of activeRoutes) {
      const liveTerm = getLiveTerminalForTarget(terminals, r.target);
      const stateLabel = liveTerm ? liveTerm.status || 'live' : 'offline';
      const link = formatThreadLink({
        workspaceId: parsed?.workspaceId,
        roomId: parsed?.roomId || r.match.roomId,
        threadRootId: r.match.threadRootId,
        label: r.title || r.target,
      });
      lines.push(`- ${link} — \`${r.target}\`（${stateLabel}）`);
    }
  }

  const unboundLive = getUnboundLiveRepoTerminals({ terminals, activeRoutes, project });

  if (unboundLive.length > 0) {
    lines.push('');
    lines.push('本仓库尚未开线程的在线会话（可发 `!open <名称或地址>`，或直接点下方卡片一键挂载）：');
    for (const t of unboundLive) {
      const key = t.name || t.address;
      const extra = [t.agent || 'agent', !t.name && t.where ? t.where : '', t.status || 'live']
        .filter(Boolean)
        .join(' · ');
      lines.push(`- \`${key}\`（${extra}）— 发 \`!open ${key}\``);
    }
  }

  lines.push('');
  lines.push('新开会话可直接点下方卡片「新建 Chief」，或发 `!new`（打开表单卡片）/ `!new <会话名> [agy|claude|codex] [可选初始任务]`。');

  if (archivedRoutes.length > 0) {
    lines.push(`历史已交接线程：${archivedRoutes.length} 条（发 \`!routes\` 查看完整映射）。`);
  }

  const cardSpec = buildAttachSessionCard(unboundLive, project?.roomName || parsed?.roomName, { config, project });
  return {
    text: lines.join('\n'),
    cardSpec,
  };
}

/**
 * Handle zero-LLM terminal control shortcuts (!status, !sessions, !open, !handover, !bind, !unbind, !routes, !screen, !stop, !keys, !help).
 * Returns string response if handled, or null if this should go to forwardToChief.
 */
export async function handleShortcut(
  userText,
  {
    config,
    project = null,
    route,
    hc,
    feedback,
    parsed,
    threadsClient = null,
    stateStore = defaultStateStore,
    watermarkStore = defaultWatermarkStore,
    handoffOptions = {},
  }
) {
  const trimmed = String(userText || '').trim();
  if (!trimmed.startsWith('!')) return null;

  const [rawCmd, ...args] = trimmed.split(/\s+/);
  const cmd = rawCmd.toLowerCase();

  if (cmd === '!help') {
    return [
      '可用快捷控制指令（零大模型开销，直接操控本机 herdr-core）：',
      '- `!new`（弹出新建表单卡片）或 `!new <会话名> [agy|claude|codex] [--model <型号>] [--effort <强度>] [--perm <权限>] [可选初始任务]` — 在本机项目目录起新 `hc` 会话并自动开专属 Thread',
      '- `!open <名称或地址> [标题]` — 将任意已有本机 `hc` 会话（如 `chief2` 或 `t59`）挂载到新 Thread',
      '- `!sessions` / `!status` — 查看本机 `hc` 会话与本房间 Session Thread（主时间线含一键挂载与「新建 Chief」卡片）',
      '- `!handover`（弹出交接选择卡片）或 `!handover <旧chief> <新chief> [标题]` — 归档旧会话 Thread、为新会话开新 Thread 并互相链接',
      '- `!menu` / `!panel` — 在当前 Chief 线程弹出快捷控制卡（换模型 / 插队新指令 / 拉取完整回复 / 停止轮次）',
      '- `!switch`（弹出换模型卡片）或 `!switch <agy|claude|codex> [--model <型号>] [--effort <强度>] [--perm <权限>] [--fresh] [--force]` — 在当前 Thread 内原地切换底层模型并自动携带原生上下文（`!switch preview` 先预览）',
      '- `!bind <名称或地址>` — 在某条 Thread 内将其绑定到指定 `hc` 会话',
      '- `!unbind` — 取消当前 Thread 的会话绑定',
      '- `!routes` — 查看当前映射表中的所有 `Thread → Chief` 路由及在线状态',
      '- `!last` — 拉取当前线程 Chief 最近一轮已完成的完整回复（含原生卡片/附件）',
      '- `!screen [行数]` — 查看当前线程对应终端的最新画面（默认 40 行）',
      '- `!stop` — 立即中断当前运行中的轮次（`hc interrupt`）',
      '- `!now <新指令>` — Chief 正忙时立刻中断当前轮次并切到这条新指令',
      '- `!keys <按键...>` — 向阻塞的交互弹窗发送按键（如 `!keys enter`、`!keys esc`）',
    ].join('\n');
  }

  if (cmd === '!new') {
    const firstArg = (args[0] || '').trim().toLowerCase();
    if (!firstArg || firstArg === 'card' || firstArg === 'ui' || firstArg === 'menu') {
      if (!parsed?.roomId) {
        return '未识别到当前房间 ID，无法新建会话线程。';
      }
      if (!project?.repoPath) {
        return '当前房间尚未在 `routes.json` 的 `projects` 中配置项目目录（`repoPath`），无法直接拉起新会话。';
      }
      return {
        text: '请在下方卡片填写新 Chief 的名称、模型平台与运行参数（也可继续用命令行写法，如 `!new chief4 claude --effort high`）。',
        cardSpec: buildNewSessionCardSpec({ project, config }),
      };
    }

    const parsedNew = parseNewArgs(args, config.spawnPresets || {}, project?.defaultPreset || 'agy');
    return spawnNewSession({
      ...parsedNew,
      config,
      project,
      hc,
      parsed,
      threadsClient,
      bootWaitMs: handoffOptions.bootWaitMs,
    });
  }

  if (cmd === '!open') {
    const targetName = args[0];
    const customTitle = args.slice(1).join(' ').trim();
    if (!targetName) {
      return '用法：`!open <hc会话名或地址> [可选线程标题]`（例如 `!open chief2`、`!open t59 ui-ux`）。';
    }
    return openOrReuseSessionThread({
      targetArg: targetName,
      customTitle,
      config,
      project,
      hc,
      parsed,
      threadsClient,
    });
  }

  if (cmd === '!handover') {
    const firstArg = (args[0] || '').trim().toLowerCase();
    if (!firstArg || firstArg === 'card' || firstArg === 'ui' || firstArg === 'menu') {
      if (!parsed?.roomId) {
        return '未识别到当前房间 ID，无法执行交接。';
      }
      const roomRoutes = listRoomThreadRoutes(config, {
        roomId: parsed.roomId,
        roomName: parsed.roomName || project?.roomName,
      });
      const activeRoutes = roomRoutes.filter((r) => !r.handedOverTo);
      if (activeRoutes.length === 0) {
        return '当前房间尚无活跃的 Chief 线程可供交接（可先发 `!new` 或 `!open` 创建）。';
      }
      let terminals = [];
      if (typeof hc?.list === 'function') {
        try {
          terminals = await hc.list();
        } catch {
          terminals = [];
        }
      }
      const liveTerminals = (terminals || []).filter((t) => {
        if (t?.state !== 'live') return false;
        if (project?.repoPath && !pathMatchesRepo(t.cwd, project.repoPath)) return false;
        return Boolean(t.name || t.address);
      });
      if (liveTerminals.length === 0) {
        return '本机暂无可供接棒的在线会话，请先发 `!new` 启动新会话后再交接。';
      }
      return {
        text: '请在下方卡片选择要交出的旧会话与接棒的新会话（也可直接用命令行 `!handover <旧会话名> <新会话名> [标题]`）。',
        cardSpec: buildHandoverCardSpec({
          activeRoutes,
          liveTerminals,
          roomName: project?.roomName || parsed?.roomName,
        }),
      };
    }

    const fromTarget = args[0];
    const toTarget = args[1];
    const customTitle = args.slice(2).join(' ').trim();
    if (!fromTarget || !toTarget) {
      return '用法：`!handover`（打开选择卡片）或 `!handover <旧会话名> <新会话名> [可选标题]`（例如 `!handover chief3 chief4 接棒发版回归`）。';
    }
    return executeHandover({
      fromTarget,
      toTarget,
      customTitle,
      config,
      project,
      hc,
      parsed,
      threadsClient,
    });
  }

  if (cmd === '!bind') {
    const targetName = args[0];
    if (!targetName) {
      return '用法：`!bind <hc会话名>`（请在对应 Thread 内执行；在项目大厅新开线程请用 `!open <hc会话名>`）。';
    }
    if (!parsed?.roomId) {
      return '未识别到当前房间 ID，无法写入绑定。';
    }
    if (project && !parsed.threadRootId) {
      return `主时间线作为项目会话大厅不直接绑定单一会话；请发 \`!open ${targetName}\` 为它开一条专属 Thread，或进到某条 Thread 里再发 \`!bind ${targetName}\`。`;
    }
    let info;
    try {
      info = await hc.get(targetName);
    } catch {
      return `本机 herdr-core 中未找到名为 \`${targetName}\` 的会话，未修改路由表（发 \`!status\` 查看可用会话）。`;
    }
    if (info.state !== 'live') {
      return `会话 \`${targetName}\` 当前不是运行状态（state=${info.state}），未修改路由表。`;
    }
    const customTitle = args.slice(1).join(' ').trim();
    await upsertRoute(config.configPath, {
      roomId: parsed.roomId,
      roomName: parsed.roomName || project?.roomName,
      threadRootId: parsed.threadRootId,
      target: targetName,
      title: customTitle || targetName,
    });
    if (parsed.threadRootId && typeof hc.setLabels === 'function') {
      await hc
        .setLabels(targetName, {
          kylon_room: parsed.roomId,
          kylon_thread: parsed.threadRootId,
        })
        .catch(() => {});
    }
    return parsed.threadRootId
      ? `已将当前 Thread（\`${parsed.threadRootId}\`）绑定到本机 \`${targetName}\`，下一条消息起直接发给它。`
      : `已将当前房间默认目标切换为本机 \`${targetName}\`，下一条消息立刻生效。`;
  }

  if (cmd === '!unbind') {
    if (!parsed?.threadRootId) {
      return '`!unbind` 仅用于在 Thread 内取消该线程的会话绑定。';
    }
    const removed = await removeThreadRoute(config.configPath, {
      roomId: parsed.roomId,
      threadRootId: parsed.threadRootId,
    });
    if (!removed) {
      return '当前 Thread 本身就没有独立绑定。';
    }
    return project
      ? '已取消当前 Thread 的会话绑定；如需重新绑定请发 `!bind <会话名>`。'
      : '已取消当前 Thread 的独立绑定，恢复跟随房间默认 Chief。';
  }

  if (cmd === '!sessions' && project && !parsed?.threadRootId) {
    return renderProjectLobby({ project, config, hc, parsed });
  }

  if (cmd === '!status' || cmd === '!sessions') {
    const table = await hc.listTable();
    const parts = [];
    if (route) {
      const hoNote = route.handedOverTo
        ? `（已交接给 ${formatThreadLink({
            workspaceId: parsed?.workspaceId,
            roomId: parsed?.roomId,
            threadRootId: route.handedOverTo.threadRootId,
            label: route.handedOverTo.title || route.handedOverTo.target,
          })}）`
        : '';
      parts.push(`当前路由目标：\`${route.target}\`（模式：${route.mode}）${hoNote}`);
      const parkedEntries = Object.values(route.providerSessions || {}).filter(
        (p) => p?.target && p.target !== route.target
      );
      if (parkedEntries.length > 0) {
        parts.push(
          `同线程已停泊会话：${parkedEntries.map((p) => `\`${p.target}\` (${p.provider})`).join('、')}（可发 \`!switch <provider>\` 增量切回）`
        );
      }
      if (route.pendingHandoff?.toTarget === route.target) {
        parts.push(
          `待注入交接上下文：${route.pendingHandoff.mode === 'delta' ? '增量' : '全量'}（来自 \`${route.pendingHandoff.fromTarget}\`，下条消息自动携带）`
        );
      }
    } else if (project && !parsed?.threadRootId) {
      parts.push(`当前位置：项目会话大厅（${project.roomName || parsed?.roomId}）`);
    } else {
      parts.push('当前线程尚未绑定本机会话（发 `!bind <会话名>` 绑定，或在主时间线发 `!open <会话名>` 新开线程）。');
    }

    const roomThreads = listRoomThreadRoutes(config, {
      roomId: parsed?.roomId,
      roomName: parsed?.roomName,
    });
    if (roomThreads.length > 0) {
      parts.push('');
      parts.push('本房间已绑定的 Session Thread：');
      for (const r of roomThreads) {
        const link = formatThreadLink({
          workspaceId: parsed?.workspaceId,
          roomId: parsed?.roomId || r.match.roomId,
          threadRootId: r.match.threadRootId,
          label: r.title || r.target,
        });
        const suffix = r.handedOverTo ? `（已交接 → \`${r.handedOverTo.target}\`）` : '';
        parts.push(`- ${link} → \`${r.target}\`${suffix}`);
      }
    }

    parts.push('');
    parts.push(`\`\`\`\n${table || '(无运行中的 hc 会话)'}\n\`\`\``);
    return parts.join('\n');
  }

  if (cmd === '!routes') {
    if (config.routes.length === 0 && !config.fallbackTarget) {
      return `映射表为空（${config.configPath}）。`;
    }
    const rows = [];
    for (const r of config.routes) {
      let state = 'offline';
      try {
        const info = await hc.get(r.target);
        state = `${info.state}/${info.status?.state || 'idle'}`;
      } catch {
        state = 'not found';
      }
      const matchDesc = r.match?.threadRootId
        ? formatThreadLink({
            workspaceId: parsed?.workspaceId,
            roomId: r.match.roomId,
            threadRootId: r.match.threadRootId,
            label: r.title || `thread:${r.match.threadRootId}`,
          })
        : r.match?.roomId
          ? `room=${r.match.roomId}`
          : 'any';
      const hoSuffix = r.handedOverTo ? ` · 已交接→\`${r.handedOverTo.target}\`` : '';
      rows.push(`- \`${r.id}\`: ${matchDesc} → \`${r.target}\` (${r.mode || config.defaultMode}, ${state}${hoSuffix})`);
    }
    if (config.fallbackTarget) {
      rows.push(`- \`fallback\`: default → \`${config.fallbackTarget}\` (${config.defaultMode})`);
    }
    return `当前路由表（\`${config.configPath}\`）：\n${rows.join('\n')}`;
  }

  if (!route) {
    return '当前房间/线程未配置目标 Chief，无法执行此指令（发送 `!routes` 查看映射表）。';
  }

  if (cmd === '!menu' || cmd === '!panel') {
    let info = null;
    try {
      info = await hc.get(route.target);
    } catch {
      info = null;
    }
    const provider = info ? detectProviderFromInfo(info) : 'unknown';
    const statusLabel = info ? info.status?.state || info.state || 'live' : 'offline';
    return {
      text: `当前线程已绑定 \`${route.target}\`（${provider} · 状态：${statusLabel}），请直接点下方快捷控制卡操作。`,
      cardSpec: buildThreadMenuCardSpec({ route, info }),
    };
  }

  if (cmd === '!switch') {
    return handleSwitchCommand({
      args,
      route,
      config,
      hc,
      parsed,
      watchStore: defaultWatchStore,
      handoffOptions,
    });
  }

  if (cmd === '!last') {
    let info;
    try {
      info = await hc.get(route.target);
    } catch {
      return `本机 herdr-core 中未找到会话 \`${route.target}\`。`;
    }
    const snap = await hc.read(route.target, Math.max(config.readHistoryLines || 200, 220));
    const screenText = snap.text || '';
    const cachedWm = await watermarkStore?.read(route.target).catch(() => null);
    const nativeRes = await readNativeTurnReplyWithMeta(info, {
      knownTranscriptPath: getKnownTranscriptPath(cachedWm, info),
    }).catch(() => ({ reply: '', transcriptPath: null }));
    const reply = nativeRes.reply || extractLatestTurnReply(screenText, info.status?.msg || '');
    if (info.status?.state === 'working' && hasActiveForegroundSpinner(screenText) && !reply) {
      return `\`${route.target}\` 目前正在前台运行中（turn ${info.turn ?? '?'}），尚未输出回复。发 \`!screen\` 可查看实时画面，或发 \`!stop\` 中断。`;
    }
    if (!reply) {
      return `未在 \`${route.target}\` 终端历史中找到可提取的最新回复，可发 \`!screen\` 查看原始画面。`;
    }
    await watermarkStore
      ?.markDelivered(route.target, {
        turn: info.turn,
        statusMs: info.status_ms,
        screenText,
        deliveredReply: reply,
        transcriptPath: nativeRes.transcriptPath || '',
        transcriptCreatedMs: typeof info.created_ms === 'number' ? info.created_ms : null,
      })
      .catch(() => {});
    return { text: reply, richPostProcess: true };
  }

  if (cmd === '!screen') {
    const lines = Math.min(Math.max(Number(args[0]) || 40, 10), 200);
    const snap = await hc.read(route.target, lines);
    const text = (snap.text || '').trim().slice(-3500);
    return `\`${route.target}\` 最新画面（最多 ${lines} 行）：\n\`\`\`\n${text || '(空)'}\n\`\`\``;
  }

  if (cmd === '!stop') {
    const cmdCtx = (await feedback?.markInterrupting(parsed, trimmed)) || parsed;
    const saved = await stateStore.read(route.target);
    if (saved.inFlight?.ctx) {
      await feedback?.clearWorking(saved.inFlight.ctx);
    }
    await stateStore.clear(route.target);
    await defaultWatchStore.clear(route.target);
    await hc.interrupt(route.target);
    await feedback?.markDone(cmdCtx);
    return `已向 \`${route.target}\` 发送中断信号（\`hc interrupt\`），当前任务已停止。`;
  }

  if (cmd === '!keys') {
    if (args.length === 0) {
      return '用法：`!keys enter`、`!keys esc`、`!keys down enter`';
    }
    await hc.keys(route.target, args);
    return `已向 \`${route.target}\` 发送按键：\`${args.join(' ')}\``;
  }

  if (cmd === '!now') {
    if (args.length === 0) {
      return '用法：`!now <要立刻执行的新指令>`（Chief 正忙时会先中断当前轮次，再立刻送入这条指令）。';
    }
    return null;
  }

  return null;
}

const PROVIDER_ALIASES = {
  agy: 'agy',
  antigravity: 'agy',
  gemini: 'agy',
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'codex',
  openai: 'codex',
};

function normalizeProviderAlias(token) {
  const key = String(token || '').trim().toLowerCase();
  return PROVIDER_ALIASES[key] || null;
}

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

const PERMISSION_ALIASES = {
  bypass: 'bypass',
  yolo: 'bypass',
  skip: 'bypass',
  danger: 'bypass',
  'bypasspermissions': 'bypass',
  'dangerously-skip-permissions': 'bypass',
  auto: 'auto',
  edits: 'edits',
  'accept-edits': 'edits',
  acceptedits: 'edits',
  plan: 'plan',
  readonly: 'plan',
  'read-only': 'plan',
  ask: 'ask',
  manual: 'ask',
  safe: 'ask',
};

function normalizePermissionAlias(token) {
  const key = String(token || '').trim().toLowerCase();
  return PERMISSION_ALIASES[key] || '';
}

export function parseSwitchArgs(args = []) {
  let targetArg = '';
  let model = '';
  let effort = '';
  let permission = '';
  let preview = false;
  let fresh = false;
  let force = false;

  for (let i = 0; i < args.length; i++) {
    const raw = String(args[i] || '').trim();
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (lower === 'card' || lower === 'ui' || lower === 'menu') {
      continue;
    }
    if (lower === 'preview' || lower === '--preview' || lower === '--dry-run') {
      preview = true;
      continue;
    }
    if (lower === '--fresh') {
      fresh = true;
      continue;
    }
    if (lower === '--force') {
      force = true;
      continue;
    }
    if (lower === '--model' && i + 1 < args.length) {
      model = String(args[++i] || '').trim();
      continue;
    }
    if (lower.startsWith('--model=')) {
      model = raw.slice('--model='.length).trim();
      continue;
    }
    if (lower === '--effort' && i + 1 < args.length) {
      effort = String(args[++i] || '').trim().toLowerCase();
      continue;
    }
    if (lower.startsWith('--effort=')) {
      effort = raw.slice('--effort='.length).trim().toLowerCase();
      continue;
    }
    if ((lower === '--perm' || lower === '--permission') && i + 1 < args.length) {
      permission = String(args[++i] || '').trim().toLowerCase();
      continue;
    }
    if (lower.startsWith('--perm=')) {
      permission = raw.slice('--perm='.length).trim().toLowerCase();
      continue;
    }
    if (lower.startsWith('--permission=')) {
      permission = raw.slice('--permission='.length).trim().toLowerCase();
      continue;
    }
    if (!raw.startsWith('-') && !targetArg) {
      targetArg = raw;
    }
  }

  return { targetArg, model, effort, permission, preview, fresh, force };
}

async function allocateSwitchedSessionName(oldTarget, toProvider, hc) {
  const baseRaw = String(oldTarget || 'session')
    .toLowerCase()
    .replace(/(?:-(?:agy|claude|codex))+(?:-\d+)?$/i, '')
    .replace(/[^a-z0-9_-]/g, '');
  const base = (baseRaw || 'session').slice(0, 20);

  for (let n = 1; n <= 20; n++) {
    const suffix = n === 1 ? `-${toProvider}` : `-${toProvider}-${n}`;
    const candidate = `${base}${suffix}`.slice(0, 32);
    try {
      const existing = await hc.get(candidate);
      if (!existing || existing.state !== 'live') {
        return candidate;
      }
    } catch {
      return candidate;
    }
  }
  return `${base.slice(0, 12)}-${toProvider}-${Date.now().toString(36).slice(-4)}`;
}

function stripFlagWithValue(argv, flags) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || '');
    if (flags.includes(a)) {
      i += 1;
      continue;
    }
    if (flags.some((f) => a.startsWith(`${f}=`))) {
      continue;
    }
    out.push(argv[i]);
  }
  return out;
}

/**
 * Parse CLI arguments for `!new <name> [provider] [--model <m>] [--effort <e>] [--perm <p>] [initial task...]`.
 */
export function parseNewArgs(args = [], presets = {}, defaultPreset = 'agy') {
  const sessionName = String(args[0] || '').trim();
  let presetKey = defaultPreset || 'agy';
  let model = '';
  let effort = '';
  let permission = '';
  const taskTokens = [];
  let providerConsumed = false;

  for (let i = 1; i < args.length; i++) {
    const raw = String(args[i] || '').trim();
    if (!raw) continue;
    const lower = raw.toLowerCase();

    if (lower === '--model' && i + 1 < args.length) {
      model = String(args[++i] || '').trim();
      continue;
    }
    if (lower.startsWith('--model=')) {
      model = raw.slice('--model='.length).trim();
      continue;
    }
    if (lower === '--effort' && i + 1 < args.length) {
      effort = String(args[++i] || '').trim().toLowerCase();
      continue;
    }
    if (lower.startsWith('--effort=')) {
      effort = raw.slice('--effort='.length).trim().toLowerCase();
      continue;
    }
    if ((lower === '--perm' || lower === '--permission') && i + 1 < args.length) {
      permission = String(args[++i] || '').trim().toLowerCase();
      continue;
    }
    if (lower.startsWith('--perm=')) {
      permission = raw.slice('--perm='.length).trim().toLowerCase();
      continue;
    }
    if (lower.startsWith('--permission=')) {
      permission = raw.slice('--permission='.length).trim().toLowerCase();
      continue;
    }

    if (!providerConsumed && taskTokens.length === 0) {
      const normalized = normalizeProviderAlias(raw);
      if (presets[lower]) {
        presetKey = lower;
        providerConsumed = true;
        continue;
      }
      if (normalized && presets[normalized]) {
        presetKey = normalized;
        providerConsumed = true;
        continue;
      }
    }

    taskTokens.push(raw);
  }

  return {
    sessionName,
    presetKey,
    model,
    effort,
    permission,
    initialTask: taskTokens.join(' ').trim(),
  };
}

/**
 * Shared provider-aware argv builder used by both `!new` and `!switch`.
 */
export function buildProviderLaunchArgv({
  preset,
  toProvider,
  toTarget = '',
  model = '',
  effort = '',
  permission = '',
  initialTask = '',
  forSwitch = false,
  config = {},
  useDefaultModel = false,
}) {
  let argv = [...(preset?.cmd || [])];

  const normPerm = permission ? normalizePermissionAlias(permission) : '';
  if (normPerm) {
    argv = argv.filter(
      (a) =>
        a !== '--dangerously-skip-permissions' &&
        a !== '--dangerously-bypass-approvals-and-sandbox' &&
        a !== '--full-auto'
    );
    argv = stripFlagWithValue(argv, ['--permission-mode', '--mode', '-s', '--sandbox', '-a', '--ask-for-approval']);

    if (toProvider === 'claude') {
      if (normPerm === 'bypass') argv.push('--dangerously-skip-permissions');
      else if (normPerm === 'auto') argv.push('--permission-mode', 'auto');
      else if (normPerm === 'edits') argv.push('--permission-mode', 'acceptEdits');
      else if (normPerm === 'plan') argv.push('--permission-mode', 'plan');
      else if (normPerm === 'ask') argv.push('--permission-mode', 'manual');
    } else if (toProvider === 'agy') {
      if (normPerm === 'bypass') argv.push('--dangerously-skip-permissions');
      else if (normPerm === 'auto') argv.push('--mode', 'auto');
      else if (normPerm === 'edits') argv.push('--mode', 'accept-edits');
      else if (normPerm === 'plan') argv.push('--mode', 'plan');
    } else if (toProvider === 'codex') {
      if (normPerm === 'bypass') argv.push('--dangerously-bypass-approvals-and-sandbox');
      else if (normPerm === 'auto') argv.push('-s', 'workspace-write', '-a', 'on-request');
      else if (normPerm === 'edits') argv.push('-s', 'workspace-write', '-a', 'on-request');
      else if (normPerm === 'plan') argv.push('-s', 'read-only', '-a', 'on-request');
      else if (normPerm === 'ask') argv.push('-s', 'workspace-write', '-a', 'untrusted');
    }
  }

  let sessionUuid = null;
  if (forSwitch) {
    if (toProvider === 'codex' && !argv.includes('--no-daemon')) {
      argv.push('--no-daemon');
    }
    if (toProvider === 'claude') {
      sessionUuid = randomUUID();
      if (!argv.includes('--session-id')) {
        argv.push('--session-id', sessionUuid);
      }
      if (toTarget && !argv.includes('-n') && !argv.includes('--name')) {
        argv.push('-n', toTarget);
      }
    }
  }

  const { resolvedModel, resolvedEffort } = resolveLaunchModelAndEffort({
    toProvider,
    model,
    effort,
    config,
    useDefaultModel,
  });

  if (resolvedModel) {
    argv = stripFlagWithValue(argv, ['--model', '-m']);
    argv.push('--model', resolvedModel);
  }
  if (resolvedEffort) {
    if (toProvider === 'claude' || toProvider === 'agy') {
      argv = stripFlagWithValue(argv, ['--effort']);
      argv.push('--effort', resolvedEffort);
    } else if (toProvider === 'codex') {
      argv.push('-c', `model_reasoning_effort="${resolvedEffort}"`);
    }
  }

  if (initialTask) {
    if (preset?.taskFlag) {
      argv.push(preset.taskFlag, initialTask);
    } else if (preset?.taskPositional) {
      argv.push(initialTask);
    }
  }

  return { argv, sessionUuid, resolvedModel, resolvedEffort };
}

export function buildSpawnArgvForSwitch({
  preset,
  toProvider,
  toTarget,
  model = '',
  effort = '',
  permission = '',
  config = {},
  useDefaultModel = false,
}) {
  return buildProviderLaunchArgv({
    preset,
    toProvider,
    toTarget,
    model,
    effort,
    permission,
    forSwitch: true,
    config,
    useDefaultModel,
  });
}

function makeHerdrTabId() {
  return `tb${randomBytes(16).toString('hex')}`;
}

async function bestEffortRenameHerdrTab(tabId, name, { herdrAppBin, delayMs = 700 } = {}) {
  if (!tabId || !name) return false;
  const bin = herdrAppBin || process.env.HERDR_APP_BIN || 'herdr-app';
  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return new Promise((resolve) => {
    execFile(bin, ['do', 'tab.rename', '--id', tabId, '--name', String(name).slice(0, 64)], { timeout: 4000 }, (err) => {
      resolve(!err);
    });
  });
}

async function spawnNewSession({
  sessionName,
  presetKey,
  model = '',
  effort = '',
  permission = '',
  initialTask = '',
  config,
  project,
  hc,
  parsed,
  threadsClient,
  watchStore = defaultWatchStore,
  fromCard = false,
}) {
  if (!parsed?.roomId) {
    return '未识别到当前房间 ID，无法新建会话线程。';
  }
  if (!project?.repoPath) {
    return '当前房间尚未在 `routes.json` 的 `projects` 中配置项目目录（`repoPath`），无法直接拉起新会话。';
  }
  if (typeof hc?.run !== 'function') {
    return '当前环境不支持通过 `hc run` 拉起新会话。';
  }

  const cleanEffort = effort && effort !== 'default' ? effort.trim().toLowerCase() : '';
  if (cleanEffort && !VALID_EFFORTS.has(cleanEffort)) {
    return `不支持的推理强度 \`${cleanEffort}\`，可选：\`low\`、\`medium\`、\`high\`、\`xhigh\`、\`max\`。`;
  }
  const cleanPermRaw = permission && permission !== 'default' ? permission.trim().toLowerCase() : '';
  const normalizedPerm = cleanPermRaw ? normalizePermissionAlias(cleanPermRaw) : '';
  if (cleanPermRaw && !normalizedPerm) {
    return `不支持的权限模式 \`${cleanPermRaw}\`，可选：\`bypass\`（免确认）、\`auto\`、\`edits\`（自动改文件）、\`plan\`（只读规划）、\`ask\`（逐项确认）。`;
  }

  const rawDisplayName = String(sessionName || '').trim();
  const normalizedSlug = normalizeSessionName(rawDisplayName);
  const { name: cleanName, collided } = await allocateAvailableSessionName({
    baseSlug: normalizedSlug,
    hc,
    config,
    allowSuffixOnCollision: fromCard || !normalizedSlug,
  });
  if (collided) {
    return `本机已存在运行中的同名会话 \`${cleanName}\`；如需直接挂载它请发 \`!open ${cleanName}\`。`;
  }

  const presets = config.spawnPresets || {};
  const rawKey = String(presetKey || project.defaultPreset || 'agy').trim().toLowerCase();
  const resolvedKey = presets[rawKey] ? rawKey : normalizeProviderAlias(rawKey) || rawKey;
  const preset = presets[resolvedKey];
  if (!preset || !Array.isArray(preset.cmd) || preset.cmd.length === 0) {
    return `未找到名为 \`${resolvedKey}\` 的启动预设（可用：${Object.keys(presets).join(' / ') || '无'}）。`;
  }

  const providerSlug = normalizeProviderAlias(resolvedKey) || resolvedKey;
  const { argv, resolvedModel, resolvedEffort } = buildProviderLaunchArgv({
    preset,
    toProvider: providerSlug,
    toTarget: cleanName,
    model: String(model || '').trim(),
    effort: cleanEffort,
    permission: normalizedPerm,
    initialTask: String(initialTask || '').trim(),
    forSwitch: false,
    config,
    useDefaultModel: fromCard,
  });

  const herdrSpaceId = String(project?.herdrSpaceId || '').trim();
  const herdrTabId = herdrSpaceId ? makeHerdrTabId() : '';

  await hc.run({
    name: cleanName,
    cwd: project.repoPath,
    argv,
    labels: {
      kylon_room: parsed.roomId,
      kylon_origin: 'kylon_new',
      ...(herdrSpaceId ? { 'herdr.space': herdrSpaceId, 'herdr.tab': herdrTabId } : {}),
    },
    noParent: true,
    bg: true,
    keep: Boolean(herdrSpaceId),
  });

  if (herdrSpaceId && herdrTabId && config?.herdrAppBin !== false) {
    await bestEffortRenameHerdrTab(herdrTabId, rawDisplayName || cleanName, {
      herdrAppBin: config?.herdrAppBin,
      delayMs: 500,
    }).catch(() => false);
  }

  const extraTags = [
    resolvedModel || '',
    resolvedEffort ? `effort=${resolvedEffort}` : '',
    normalizedPerm ? `perm=${normalizedPerm}` : '',
  ].filter(Boolean);
  const presetDesc = extraTags.length > 0
    ? `${preset.label || resolvedKey} / ${extraTags.join(', ')}`
    : preset.label || resolvedKey;

  if (!threadsClient) {
    return `已在本机拉起新会话 \`${cleanName}\`（${presetDesc}），但当前环境未启用自动建线程，请手动 \`!bind ${cleanName}\`。`;
  }

  const roomSuffix = project.roomName || resolvedKey;
  let displayTitle;
  if (!rawDisplayName || rawDisplayName.toLowerCase() === cleanName.toLowerCase()) {
    displayTitle = `${rawDisplayName || cleanName} — ${roomSuffix}`;
  } else if (normalizedSlug === cleanName) {
    displayTitle = `${rawDisplayName} — ${roomSuffix}`;
  } else {
    displayTitle = `${rawDisplayName} (${cleanName}) — ${roomSuffix}`;
  }
  const created = await threadsClient.createSessionThread({
    workspaceId: parsed.workspaceId,
    roomId: parsed.roomId,
    target: cleanName,
    title: displayTitle,
    agentName: presetDesc,
    cwd: project.repoPath,
    participants: parsed.authorId ? [parsed.authorId] : [],
  });

  await upsertRoute(config.configPath, {
    roomId: parsed.roomId,
    roomName: parsed.roomName || project.roomName,
    threadRootId: created.threadRootId,
    target: cleanName,
    title: created.title,
    description: `Session thread for ${cleanName} (${resolvedKey})`,
  });

  if (typeof hc.setLabels === 'function') {
    await hc
      .setLabels(cleanName, {
        kylon_room: parsed.roomId,
        kylon_thread: created.threadRootId,
      })
      .catch(() => {});
  }

  const trimmedTask = String(initialTask || '').trim();
  if (trimmedTask) {
    if (typeof threadsClient.postThreadNote === 'function') {
      const preview = trimmedTask.length > 1800 ? `${trimmedTask.slice(0, 1800)}\n…（已完整送入终端）` : trimmedTask;
      await threadsClient
        .postThreadNote({
          workspaceId: parsed.workspaceId,
          roomId: parsed.roomId,
          threadRootId: created.threadRootId,
          text: [
            `已启动 \`${cleanName}\`（${presetDesc}）并送入初始任务，当前正在后台执行中，首轮完成后会自动发回本线程（可随时发 \`!screen\` 查看实时进度）：`,
            '',
            preview,
          ].join('\n'),
        })
        .catch(() => {});
    }
    if (typeof watchStore?.write === 'function') {
      await watchStore
        .write(cleanName, {
          target: cleanName,
          roomId: parsed.roomId,
          threadRootId: created.threadRootId,
          hcBin: config.hcBin || process.env.HERDR_HC_BIN || 'hc',
          readHistoryLines: config.readHistoryLines || 200,
          beforeText: '',
          sentText: trimmedTask,
          beforeStatusMsg: '',
          lastDeliveredText: '',
          createdAt: new Date().toISOString(),
          bootGraceUntilMs: Date.now() + 25000,
        })
        .catch(() => {});
    }
  } else if (typeof threadsClient.postThreadNote === 'function') {
    await threadsClient
      .postThreadNote({
        workspaceId: parsed.workspaceId,
        roomId: parsed.roomId,
        threadRootId: created.threadRootId,
        text: `\`${cleanName}\` 已就绪（${presetDesc}），请直接在下方输入框发送你的第一个任务（支持任意长文、代码、截图与附件；开始处理亮 👀，完成后亮 ✅）。`,
      })
      .catch(() => {});
  }

  const link = formatThreadLink({
    workspaceId: parsed.workspaceId,
    roomId: parsed.roomId,
    threadRootId: created.threadRootId,
    label: created.title,
  });
  const taskNote = trimmedTask
    ? '并已送入初始任务（后台执行中，完成后会自动发回该线程），'
    : '请点进专属线程直接发送你的第一个任务：';
  return trimmedTask
    ? `已在本机拉起新会话 \`${cleanName}\`（${presetDesc} · \`${project.repoPath}\`），${taskNote}专属线程已就绪：${link}。`
    : `已在本机拉起新会话 \`${cleanName}\`（${presetDesc} · \`${project.repoPath}\`），${taskNote}${link}。`;
}

async function executeHandover({ fromTarget, toTarget, customTitle = '', config, project, hc, parsed, threadsClient }) {
  if (!fromTarget || !toTarget) {
    return '请同时选择或填写旧会话与接棒的新会话。';
  }
  if (fromTarget === toTarget) {
    return '旧会话名与新会话名不能相同。';
  }
  if (!parsed?.roomId) {
    return '未识别到当前房间 ID，无法执行交接。';
  }

  let info;
  try {
    info = await hc.get(toTarget);
  } catch {
    return `本机 herdr-core 中未找到新会话 \`${toTarget}\`，请先确认新会话已启动。`;
  }
  if (info.state !== 'live') {
    return `新会话 \`${toTarget}\` 当前不是运行状态（state=${info.state}），无法交接。`;
  }

  const oldRoute = findRouteForTarget(config, {
    roomId: parsed.roomId,
    roomName: parsed.roomName,
    target: fromTarget,
  });

  const existingNew = findRouteForTarget(config, {
    roomId: parsed.roomId,
    roomName: parsed.roomName,
    target: toTarget,
  });

  let newThreadRootId = existingNew?.match?.threadRootId || null;
  let newTitle = customTitle || existingNew?.title || `${toTarget} — 接棒 ${fromTarget}`;

  if (!newThreadRootId) {
    if (!threadsClient) {
      return '当前环境未启用线程创建器，无法自动建新线程。';
    }
    const created = await threadsClient.createSessionThread({
      workspaceId: parsed.workspaceId,
      roomId: parsed.roomId,
      target: toTarget,
      title: newTitle,
      agentName: info.status?.app || info.foreground?.name || '',
      cwd: info.cwd || '',
      fromTarget,
      fromThreadRootId: oldRoute?.match?.threadRootId || null,
      participants: parsed.authorId ? [parsed.authorId] : [],
    });
    newThreadRootId = created.threadRootId;
    newTitle = created.title;
  }

  await upsertRoute(config.configPath, {
    roomId: parsed.roomId,
    roomName: parsed.roomName || project?.roomName,
    threadRootId: newThreadRootId,
    target: toTarget,
    title: newTitle,
    handedOverFrom: fromTarget,
    description: `Session thread for ${toTarget} (handed over from ${fromTarget})`,
  });

  if (typeof hc.setLabels === 'function') {
    await hc
      .setLabels(toTarget, {
        kylon_room: parsed.roomId,
        kylon_thread: newThreadRootId,
      })
      .catch(() => {});
  }

  const markedOld = await markRouteHandedOver(config.configPath, {
    roomId: parsed.roomId,
    fromTarget,
    toTarget,
    toThreadRootId: newThreadRootId,
    toTitle: newTitle,
  });

  const newLink = formatThreadLink({
    workspaceId: parsed.workspaceId,
    roomId: parsed.roomId,
    threadRootId: newThreadRootId,
    label: newTitle,
  });

  if (markedOld?.match?.threadRootId && threadsClient) {
    await threadsClient
      .postThreadNote({
        workspaceId: parsed.workspaceId,
        roomId: parsed.roomId,
        threadRootId: markedOld.match.threadRootId,
        text: `会话 \`${fromTarget}\` 已交接给新会话 ${newLink}，本线程归档保留。`,
      })
      .catch(() => {});
  }

  return `已完成交接：\`${fromTarget}\` → ${newLink}。旧线程已归档并留有跳转链接，直接进入新线程继续对话即可。`;
}

export function buildHandoverCardSpec({ activeRoutes = [], liveTerminals = [], roomName = '' } = {}) {
  const fromField =
    activeRoutes.length >= 2
      ? {
          type: 'select',
          fieldId: 'handover_from',
          label: '交出工作的旧会话',
          options: activeRoutes.slice(0, 25).map((r) => ({
            value: r.target,
            label: `${r.target}（${r.title || r.target}）`,
          })),
        }
      : {
          type: 'input',
          fieldId: 'handover_from',
          label: '交出工作的旧会话（当前活跃会话已自动填入）',
          defaultValue: activeRoutes[0]?.target || '',
          maxLength: 64,
        };

  const toOptions = liveTerminals.slice(0, 25).map((t) => {
    const key = t.name || t.address;
    const label = `${key}（${[t.agent || 'agent', t.status || 'live'].filter(Boolean).join(' · ')}）`;
    return { value: key, label };
  });

  const toField =
    toOptions.length >= 2
      ? {
          type: 'select',
          fieldId: 'handover_to',
          label: '接棒的新会话',
          options: toOptions,
        }
      : {
          type: 'input',
          fieldId: 'handover_to',
          label: '接棒的新会话（可改填其他在线会话名）',
          defaultValue: toOptions[0]?.value || '',
          placeholder: '例如 chief4',
          maxLength: 64,
        };

  const lead = `将 ${roomName || '本房间'} 的旧会话线程正式交接给新会话（旧线程将自动归档并留跳转链接；随时可提交，未提交前不会改动任何会话）`;
  const blocks = [
    { type: 'markdown', content: lead },
    {
      type: 'field_group',
      fields: [
        fromField,
        toField,
        {
          type: 'input',
          fieldId: 'handover_title',
          label: '新线程标题（可选，留空自动命名）',
          placeholder: '例如 chief4 — 接棒发版回归',
          maxLength: 100,
        },
      ],
    },
  ];
  const actions = [
    { type: 'button', actionId: 'handover_confirm', label: '确认交接并归档旧线程', style: 'primary' },
    { type: 'button', actionId: 'handover_cancel', label: '暂不交接', style: 'secondary' },
  ];
  const fallbackText =
    `将 ${roomName || '本房间'} 的旧会话交接给新会话并归档旧线程。` +
    '选择交出工作的旧会话、接棒的新会话与可选标题后点「确认交接并归档旧线程」，点「暂不交接」保持现状。';

  return { blocks, actions, fallbackText };
}

export function buildThreadMenuCardSpec({ route = {}, info = null } = {}) {
  const target = route?.target || 'unknown';
  const provider = info ? detectProviderFromInfo(info) : 'unknown';
  const statusLabel = info ? info.status?.state || info.state || 'live' : 'offline';
  const lead = `当前线程会话快捷控制（会话：${target} · 平台：${provider} · 状态：${statusLabel}；随时可操作，未点击前不会改动任何会话）`;

  const blocks = [{ type: 'markdown', content: lead }];
  const actions = [
    { type: 'button', actionId: 'menu_switch', label: '切换底层模型', style: 'secondary' },
    {
      type: 'button',
      actionId: 'menu_now',
      label: '打断并插队新指令',
      style: 'secondary',
      input: {
        presentation: 'inline',
        title: '立刻打断并插队新指令',
        description: '如果 Chief 当前正忙，会先中断当前轮次，再立刻把这条指令送入终端。',
        submitLabel: '立刻发送',
        fields: [
          {
            type: 'textarea',
            fieldId: 'menu_now_prompt',
            label: '要立刻执行的新指令',
            placeholder: '输入要插队执行的指令内容',
            maxLength: 4000,
            minRows: 2,
            maxRows: 6,
          },
        ],
      },
    },
    { type: 'button', actionId: 'menu_last', label: '拉取最新完整回复', style: 'secondary' },
    {
      type: 'button',
      actionId: 'menu_stop',
      label: '停止当前轮次',
      style: 'danger',
      confirm: {
        title: '确认停止当前轮次？',
        description: `将向 ${target} 发送中断信号（hc interrupt），正在执行的步骤会被中止。`,
        confirmLabel: '确认停止',
      },
    },
  ];
  const fallbackText =
    `当前线程会话快捷控制（${target} / ${provider}，状态：${statusLabel}）。` +
    '可选操作：切换底层模型、打断并插队新指令、拉取最新完整回复、停止当前轮次。';
  return { blocks, actions, fallbackText };
}

function detectProviderFromButtonClick(interactionText, prefixGroup) {
  // Check explicit actionId (`new_provider_agy`, `lobby_provider_claude`, `switch_provider_codex`, etc.)
  const actionMatch = interactionText.match(new RegExp(`(?:${prefixGroup})_provider_([a-z0-9_-]+)`, 'i'));
  if (actionMatch?.[1]) return actionMatch[1].toLowerCase();

  // Check modal field prefix (`new_agy_model=`, `lobby_claude_effort=`, `switch_codex_perm=`)
  const fieldMatch = interactionText.match(
    new RegExp(`\\b(?:${prefixGroup})_(agy|claude|codex)_(?:model|effort|perm|name|task|mode)\\s*=`, 'i')
  );
  if (fieldMatch?.[1]) return fieldMatch[1].toLowerCase();

  // Fallback to button display label (`clicked "Antigravity (Gemini)"` / `"Claude Code"` / `"Codex"`)
  const clickedMatch = interactionText.match(/clicked\s+"([^"]+)"/i);
  if (clickedMatch?.[1]) {
    const lbl = clickedMatch[1].toLowerCase();
    if (/antigravity|gemini|\bagy\b/.test(lbl)) return 'agy';
    if (/claude/.test(lbl)) return 'claude';
    if (/codex/.test(lbl)) return 'codex';
  }
  return '';
}

export function parseNewSessionCardInteraction(userText) {
  const raw = String(userText || '');
  const interactionMatch = raw.match(/Interaction:[\s\S]*/i);
  if (!interactionMatch) return null;
  const interactionText = interactionMatch[0];

  // Never intercept `!switch` cards
  if (/切换当前线程的底层模型|switch_provider_|switch_(?:agy|claude|codex)_/.test(raw)) {
    return null;
  }

  // Lobby unbound-session card "新建 Chief" button -> opens the 3-provider `!new` modal picker card
  if (/lobby_open_new_picker/i.test(interactionText) || (
    /项目大厅|尚未挂载|选择要挂载/.test(raw) &&
    /clicked\s+"?[^"\n]*新建\s*Chief/i.test(interactionText) &&
    !/lobby_new_/.test(interactionText)
  )) {
    return { action: 'open_picker' };
  }

  const isNewOrLobbyCard =
    /新建本机\s*Chief\s*会话|项目大厅快捷入口|new_provider_|lobby_provider_|new_(?:agy|claude|codex|session)_|lobby_(?:agy|claude|codex|new)_|确认新建并启动|暂不新建/.test(
      raw
    );
  if (!isNewOrLobbyCard) return null;

  if (/clicked\s+"?[^"\n]*暂不新建|new_session_cancel/i.test(interactionText)) {
    return { action: 'cancel' };
  }

  // New per-provider modal flow (`new_provider_<p>` or `lobby_provider_<p>`)
  const provider = detectProviderFromButtonClick(interactionText, 'new|lobby');
  if (provider) {
    const fieldScope = new RegExp(`\\blobby_${provider}_`, 'i').test(interactionText) || /lobby_provider_|项目大厅快捷入口/.test(raw)
      ? `lobby_${provider}`
      : `new_${provider}`;
    return {
      action: 'confirm',
      source: fieldScope.startsWith('lobby_') ? 'lobby_provider_modal' : 'new_provider_modal',
      provider,
      model: extractInteractionField(interactionText, `${fieldScope}_model`),
      effort: extractInteractionField(interactionText, `${fieldScope}_effort`),
      permission: extractInteractionField(interactionText, `${fieldScope}_perm`),
      sessionName: extractInteractionField(interactionText, `${fieldScope}_name`),
      initialTask: extractInteractionField(interactionText, `${fieldScope}_task`),
    };
  }

  // Legacy Lobby single modal (`lobby_new_*`)
  if (/lobby_open_new_modal|lobby_new_(?:name|provider|effort|perm|model|task)/i.test(interactionText)) {
    return {
      action: 'confirm',
      source: 'lobby_modal',
      sessionName: extractInteractionField(interactionText, 'lobby_new_name'),
      provider: extractInteractionField(interactionText, 'lobby_new_provider'),
      effort: extractInteractionField(interactionText, 'lobby_new_effort'),
      permission: extractInteractionField(interactionText, 'lobby_new_perm'),
      model: extractInteractionField(interactionText, 'lobby_new_model'),
      initialTask: extractInteractionField(interactionText, 'lobby_new_task'),
    };
  }

  // Legacy inline `!new` card (`new_session_*`)
  if (/clicked\s+"?[^"\n]*确认新建并启动|new_session_confirm/i.test(interactionText)) {
    return {
      action: 'confirm',
      source: 'new_card',
      sessionName: extractInteractionField(interactionText, 'new_session_name'),
      provider: extractInteractionField(interactionText, 'new_session_provider'),
      effort: extractInteractionField(interactionText, 'new_session_effort'),
      permission: extractInteractionField(interactionText, 'new_session_perm'),
      model: extractInteractionField(interactionText, 'new_session_model'),
      initialTask: extractInteractionField(interactionText, 'new_session_task'),
    };
  }

  return null;
}

export async function handleNewSessionCardInteraction(
  userText,
  { config, project, hc, parsed, threadsClient } = {}
) {
  const sub = parseNewSessionCardInteraction(userText);
  if (!sub) return null;
  if (sub.action === 'cancel') {
    return '已取消新建会话，保持现状。';
  }
  if (sub.action === 'open_picker') {
    return {
      text: '请先在下方卡片选择模型平台，点开即可按顺序配置模型、思考强度、权限与可选名称，建好后进线程发第一个任务。',
      cardSpec: buildNewSessionCardSpec({ project, config }),
    };
  }
  return spawnNewSession({
    sessionName: sub.sessionName,
    presetKey: sub.provider || project?.defaultPreset || 'agy',
    model: sub.model,
    effort: sub.effort,
    permission: sub.permission,
    initialTask: sub.initialTask,
    config,
    project,
    hc,
    parsed,
    threadsClient,
    fromCard: true,
  });
}

export function parseHandoverCardInteraction(userText) {
  const raw = String(userText || '');
  const interactionMatch = raw.match(/Interaction:[\s\S]*/i);
  if (!interactionMatch) return null;
  const interactionText = interactionMatch[0];

  const isHandoverCard =
    /旧会话线程正式交接给新会话|handover_(?:from|to|title|confirm|cancel)|确认交接并归档旧线程|暂不交接/.test(raw);
  if (!isHandoverCard) return null;

  if (/clicked\s+"?[^"\n]*暂不交接|handover_cancel/i.test(interactionText)) {
    return { action: 'cancel' };
  }
  if (/clicked\s+"?[^"\n]*确认交接并归档旧线程|handover_confirm/i.test(interactionText)) {
    return {
      action: 'confirm',
      fromTarget: extractInteractionField(interactionText, 'handover_from'),
      toTarget: extractInteractionField(interactionText, 'handover_to'),
      customTitle: extractInteractionField(interactionText, 'handover_title'),
    };
  }
  return null;
}

export async function handleHandoverCardInteraction(
  userText,
  { config, project, hc, parsed, threadsClient } = {}
) {
  const sub = parseHandoverCardInteraction(userText);
  if (!sub) return null;
  if (sub.action === 'cancel') {
    return '已取消会话交接，保持现状。';
  }
  return executeHandover({
    fromTarget: sub.fromTarget,
    toTarget: sub.toTarget,
    customTitle: sub.customTitle,
    config,
    project,
    hc,
    parsed,
    threadsClient,
  });
}

export function parseThreadMenuCardInteraction(userText) {
  const raw = String(userText || '');
  const interactionMatch = raw.match(/Interaction:[\s\S]*/i);
  if (!interactionMatch) return null;
  const interactionText = interactionMatch[0];

  const isMenuCard =
    /当前线程会话快捷控制|menu_(?:switch|now|last|stop|now_prompt)|切换底层模型|打断并插队新指令|拉取最新完整回复|停止当前轮次/.test(
      raw
    );
  if (!isMenuCard) return null;

  if (/clicked\s+"?[^"\n]*切换底层模型|menu_switch/i.test(interactionText)) {
    return { action: 'switch' };
  }
  if (/clicked\s+"?[^"\n]*打断并插队新指令|menu_now\b|menu_now_prompt\s*=/i.test(interactionText)) {
    return {
      action: 'now',
      prompt: extractInteractionField(interactionText, 'menu_now_prompt'),
    };
  }
  if (/clicked\s+"?[^"\n]*拉取最新完整回复|menu_last/i.test(interactionText)) {
    return { action: 'last' };
  }
  if (/clicked\s+"?[^"\n]*停止当前轮次|menu_stop/i.test(interactionText)) {
    return { action: 'stop' };
  }
  return null;
}

async function waitBrieflyForBoot(hc, target, maxWaitMs = 8000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const info = await hc.get(target);
      const st = info?.status?.state;
      if (st === 'idle' || st === 'done' || st === 'blocked' || info?.reported) {
        return info;
      }
    } catch {
      // keep polling briefly while hc registers the terminal
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return hc.get(target).catch(() => null);
}

function formatHandoffSourceLabel(sourceKind) {
  switch (sourceKind) {
    case 'claude_native_jsonl':
      return 'Claude 原生会话日志';
    case 'agy_native_jsonl':
      return 'Antigravity 原生会话日志';
    case 'codex_native_jsonl':
      return 'Codex 原生会话日志';
    default:
      return '终端历史兜底';
  }
}

async function handleSwitchCommand({
  args,
  route,
  config,
  hc,
  parsed,
  watchStore = defaultWatchStore,
  handoffOptions = {},
  fromCard = false,
}) {
  const opts = parseSwitchArgs(args);
  const oldTarget = route.target;
  const presets = config.spawnPresets || {};
  const availablePresets = Object.keys(presets);

  let oldInfo;
  try {
    oldInfo = await hc.get(oldTarget);
  } catch (err) {
    return `本机 herdr-core 中未找到当前会话 \`${oldTarget}\`（${err.message}），无法切换。`;
  }
  const oldProvider = detectProviderFromInfo(oldInfo);

  // 1. `!switch` with no target & not preview -> show concise status + native interactive switcher card
  if (!opts.targetArg && !opts.preview) {
    const lines = [
      `当前线程活跃会话：\`${oldTarget}\`（provider: \`${oldProvider}\`，状态: \`${oldInfo.status?.state || oldInfo.state}\`）。`,
    ];
    const parked = Object.values(route.providerSessions || {}).filter(
      (p) => p?.target && p.target !== oldTarget
    );
    if (parked.length > 0) {
      lines.push(
        `同线程已停泊：${parked.map((p) => `\`${p.target}\` (${p.provider})`).join('、')}。`
      );
    }
    if (route.pendingHandoff?.toTarget === oldTarget) {
      lines.push(
        `待注入交接：\`${route.pendingHandoff.mode}\`（来自 \`${route.pendingHandoff.fromTarget}\`，下条消息自动携带）。`
      );
    }
    lines.push('请在下方卡片直接选择目标模型、思考强度与权限模式（也可继续用命令行写法，如 `!switch claude --effort high --perm bypass`）。');
    return {
      text: lines.join('\n'),
      cardSpec: buildSwitchCardSpec({ oldTarget, oldProvider, route, config }),
    };
  }

  // Validate explicit effort / permission overrides early before touching hc
  if (opts.effort && !VALID_EFFORTS.has(opts.effort)) {
    return `不支持的推理强度 \`${opts.effort}\`，可选：\`low\`、\`medium\`、\`high\`、\`xhigh\`、\`max\`。`;
  }
  const normalizedPerm = opts.permission ? normalizePermissionAlias(opts.permission) : '';
  if (opts.permission && !normalizedPerm) {
    return `不支持的权限模式 \`${opts.permission}\`，可选：\`bypass\`（免确认）、\`auto\`、\`edits\`（自动改文件）、\`plan\`（只读规划）、\`ask\`（逐项确认）。`;
  }

  // 2. `!switch preview` -> dry-run extraction & quality inspection without switching
  if (opts.preview) {
    const previewProvider = normalizeProviderAlias(opts.targetArg) || (oldProvider === 'claude' ? 'agy' : 'claude');
    const pack = await buildContextHandoffPack({
      mode: 'full',
      oldTarget,
      oldProvider,
      toTarget: `${oldTarget}-preview`,
      toProvider: previewProvider,
      oldInfo,
      hc,
      handoffDir: handoffOptions.handoffDir || DEFAULT_HANDOFF_DIR,
      threadKey: parsed?.threadRootId || route.id || oldTarget,
      resolveOptions: {
        ...(handoffOptions.resolveOptions || {}),
        knownTranscriptPath: route.providerSessions?.[oldProvider]?.transcriptPath || undefined,
      },
      execGit: handoffOptions.execGit,
    });
    const st = pack.stats;
    const lines = [
      `交接预演完成（未切换，仍绑定 \`${oldTarget}\`）：`,
      `- 数据源：${formatHandoffSourceLabel(st.sourceKind)}${st.transcriptPath ? `（\`${st.transcriptPath}\`）` : ''}`,
      `- 原生压缩摘要：${st.hadCompactionSummary ? '已命中（直接继承旧会话最新压缩摘要）' : '无（按原始目标 + 最近轮次打包）'}`,
      `- 轮次覆盖：纳入 ${st.includedTurns}/${st.totalTurns} 轮${st.omittedTurns > 0 ? `（省略 ${st.omittedTurns} 轮，完整归档可按需检索）` : ''}，约 ~${st.approxTokens} tokens`,
      ...(pack.groundTruth?.branch ? [`- 工作区现场：分支 \`${pack.groundTruth.branch}\`，同仓活跃 Agent ${pack.groundTruth.siblingSessions.length} 个`] : []),
      ...(st.lastTurnSnippet ? [`- 最新一轮摘要（${st.lastTurnRole}）：${st.lastTurnSnippet}`] : []),
      `- 交接文件：\`${pack.handoffFile}\``,
      `- 完整归档：\`${pack.archiveFile}\``,
    ];
    return lines.join('\n');
  }

  // 3. Guard against disrupting active foreground or background work (unless `--force`)
  if (!opts.force && oldInfo.state === 'live') {
    const screenSnap =
      oldInfo.status?.state === 'working' && typeof hc.read === 'function'
        ? await hc.read(oldTarget, 30).catch(() => ({ text: '' }))
        : { text: '' };
    const busyCheck = checkSessionBusyForSwitch(oldInfo, screenSnap?.text || '');
    if (busyCheck.busy) {
      if (busyCheck.reason === 'foreground_working') {
        return `当前会话 \`${oldTarget}\` 正在前台执行中，为避免打断当前轮次未执行切换。请等它完成、发 \`!stop\`，或明确加 \`--force\`（例如 \`!switch ${opts.targetArg} --force\`）。`;
      }
      const recSummary = busyCheck.activeRecords
        .slice(0, 4)
        .map((r) => `\`${r.title}\``)
        .join('、');
      return `当前会话 \`${oldTarget}\` 还有 ${busyCheck.activeRecords.length} 个后台任务在运行（${recSummary}）。为避免破坏后台工作未执行切换；确认要停泊旧会话并切换请加 \`--force\`。`;
    }
  }

  const normalizedProvider = normalizeProviderAlias(opts.targetArg);
  const nowMs = Date.now();
  const threadKey = parsed?.threadRootId || route.id || oldTarget;
  const knownOldTranscript = route.providerSessions?.[oldProvider]?.transcriptPath || undefined;
  const nextProviderSessions = { ...(route.providerSessions || {}) };

  let toTarget = '';
  let toProvider = normalizedProvider || 'unknown';
  let pack = null;
  let switchMode = 'full';
  let reusedParked = false;
  let deltaFallbackNotice = '';
  let spawnedSessionUuid = null;
  let spawnedModel = '';
  let spawnedEffort = '';
  let bootedInfo = null;

  const hasExplicitLaunchOverrides = Boolean(opts.model || opts.effort || normalizedPerm);

  if (normalizedProvider) {
    // Switching by provider slug (`agy` / `claude` / `codex`)
    if (normalizedProvider === oldProvider && !opts.fresh && !hasExplicitLaunchOverrides) {
      return `当前会话 \`${oldTarget}\` 已经在用 \`${oldProvider}\` 了；如需新开会话或调整型号/推理强度/权限，请加 \`--fresh\`、\`--model\`、\`--effort\` 或 \`--perm\`。`;
    }

    const parked = nextProviderSessions[normalizedProvider];
    if (!opts.fresh && !hasExplicitLaunchOverrides && parked?.target && parked.target !== oldTarget) {
      let parkedInfo = null;
      try {
        parkedInfo = await hc.get(parked.target);
      } catch {
        parkedInfo = null;
      }
      if (parkedInfo?.state === 'live') {
        // Attempt returning-provider delta handoff first (T3 Code PR #38388 pattern)
        const deltaPack = await buildContextHandoffPack({
          mode: 'delta',
          oldTarget,
          oldProvider,
          toTarget: parked.target,
          toProvider: normalizedProvider,
          oldInfo,
          sinceTimestampMs: parked.parkedAtMs || 0,
          hc,
          handoffDir: handoffOptions.handoffDir || DEFAULT_HANDOFF_DIR,
          threadKey,
          nowMs,
          resolveOptions: {
            ...(handoffOptions.resolveOptions || {}),
            knownTranscriptPath: knownOldTranscript,
          },
          execGit: handoffOptions.execGit,
        });

        if (!deltaPack.stats.deltaOverflow) {
          toTarget = parked.target;
          toProvider = normalizedProvider;
          pack = deltaPack;
          switchMode = 'delta';
          reusedParked = true;
        } else {
          deltaFallbackNotice = '（离开期间新增内容超过增量阈值，已自动改为新会话全量交接）';
        }
      }
    }

    if (!reusedParked) {
      const preset = presets[normalizedProvider];
      if (!preset || !Array.isArray(preset.cmd) || preset.cmd.length === 0) {
        return `未在配置中找到 \`${normalizedProvider}\` 的启动预设（可用：${availablePresets.join(' / ') || '无'}）。`;
      }
      if (typeof hc?.run !== 'function') {
        return '当前环境不支持通过 `hc run` 启动新模型会话。';
      }

      toTarget = await allocateSwitchedSessionName(oldTarget, normalizedProvider, hc);
      toProvider = normalizedProvider;
      const targetCwd = oldInfo?.foreground?.cwd || oldInfo?.cwd || '';

      pack = await buildContextHandoffPack({
        mode: 'full',
        oldTarget,
        oldProvider,
        toTarget,
        toProvider,
        oldInfo,
        hc,
        handoffDir: handoffOptions.handoffDir || DEFAULT_HANDOFF_DIR,
        threadKey,
        nowMs,
        resolveOptions: {
          ...(handoffOptions.resolveOptions || {}),
          knownTranscriptPath: knownOldTranscript,
        },
        execGit: handoffOptions.execGit,
      });

      const { argv, sessionUuid, resolvedModel, resolvedEffort } = buildSpawnArgvForSwitch({
        preset,
        toProvider,
        toTarget,
        model: opts.model,
        effort: opts.effort,
        permission: normalizedPerm,
        config,
        useDefaultModel: fromCard,
      });
      spawnedSessionUuid = sessionUuid;
      spawnedModel = resolvedModel || '';
      spawnedEffort = resolvedEffort || '';

      const switchProject = resolveProject(config, parsed);
      const herdrSpaceId = String(
        oldInfo?.labels?.['herdr.space'] || switchProject?.herdrSpaceId || ''
      ).trim();
      const herdrTabId = herdrSpaceId ? makeHerdrTabId() : '';

      await hc.run({
        name: toTarget,
        cwd: targetCwd || undefined,
        argv,
        labels: {
          kylon_room: parsed?.roomId || route.match?.roomId || '',
          kylon_thread: parsed?.threadRootId || route.match?.threadRootId || '',
          kylon_origin: 'kylon_switch',
          ...(herdrSpaceId ? { 'herdr.space': herdrSpaceId, 'herdr.tab': herdrTabId } : {}),
        },
        noParent: true,
        bg: true,
        keep: Boolean(herdrSpaceId),
      });

      if (herdrSpaceId && herdrTabId && config?.herdrAppBin !== false) {
        await bestEffortRenameHerdrTab(herdrTabId, toTarget, {
          herdrAppBin: config?.herdrAppBin,
          delayMs: 500,
        }).catch(() => false);
      }

      bootedInfo = await waitBrieflyForBoot(hc, toTarget, handoffOptions.bootWaitMs ?? 8000);
    }
  } else {
    // Switching to an existing live named/addressed `hc` session directly
    if (opts.targetArg === oldTarget) {
      return `当前线程已经绑定在 \`${oldTarget}\`。`;
    }
    let existingInfo;
    try {
      existingInfo = await hc.get(opts.targetArg);
    } catch {
      return `未识别模型预设或本机会话 \`${opts.targetArg}\`（支持预设：${availablePresets.join(' / ')}，或已有在线 \`hc\` 会话名）。`;
    }
    if (existingInfo?.state !== 'live') {
      return `目标会话 \`${opts.targetArg}\` 当前不在线（state=${existingInfo?.state}），无法切换。`;
    }
    toTarget = existingInfo.name || opts.targetArg;
    toProvider = detectProviderFromInfo(existingInfo);
    pack = await buildContextHandoffPack({
      mode: 'full',
      oldTarget,
      oldProvider,
      toTarget,
      toProvider,
      oldInfo,
      hc,
      handoffDir: handoffOptions.handoffDir || DEFAULT_HANDOFF_DIR,
      threadKey,
      nowMs,
      resolveOptions: {
        ...(handoffOptions.resolveOptions || {}),
        knownTranscriptPath: knownOldTranscript,
      },
      execGit: handoffOptions.execGit,
    });
    if (typeof hc.setLabels === 'function' && (parsed?.threadRootId || route.match?.threadRootId)) {
      await hc
        .setLabels(toTarget, {
          kylon_room: parsed?.roomId || route.match?.roomId || '',
          kylon_thread: parsed?.threadRootId || route.match?.threadRootId || '',
        })
        .catch(() => {});
    }
  }

  // Park outgoing session metadata (never kill it!) and record new active target
  if (oldProvider !== 'unknown') {
    nextProviderSessions[oldProvider] = {
      ...(nextProviderSessions[oldProvider] || {}),
      target: oldTarget,
      provider: oldProvider,
      parkedAtMs: nowMs,
      transcriptPath: pack.stats.transcriptPath || nextProviderSessions[oldProvider]?.transcriptPath || null,
      lastMessageTsMs: pack.stats.latestTurnTsMs || nowMs,
    };
  }
  if (toProvider !== 'unknown') {
    nextProviderSessions[toProvider] = {
      ...(nextProviderSessions[toProvider] || {}),
      target: toTarget,
      provider: toProvider,
      activatedAtMs: nowMs,
      ...(spawnedSessionUuid ? { sessionId: spawnedSessionUuid } : {}),
    };
  }

  const pendingHandoff = {
    mode: switchMode,
    fromTarget: oldTarget,
    fromProvider: oldProvider,
    toTarget,
    toProvider,
    handoffFile: pack.handoffFile,
    archiveFile: pack.archiveFile,
    stats: {
      sourceKind: pack.stats.sourceKind,
      hadCompactionSummary: pack.stats.hadCompactionSummary,
      totalTurns: pack.stats.totalTurns,
      includedTurns: pack.stats.includedTurns,
      omittedTurns: pack.stats.omittedTurns,
      approxTokens: pack.stats.approxTokens,
    },
    createdAt: new Date(nowMs).toISOString(),
  };

  await updateRouteSwitchState(config.configPath, {
    roomId: parsed?.roomId || route.match?.roomId,
    threadRootId: parsed?.threadRootId || route.match?.threadRootId || null,
    target: toTarget,
    providerSessions: nextProviderSessions,
    pendingHandoff,
  });

  // Clear old watch ticket so watchd doesn't post stale background notices from the parked session
  await watchStore?.clear(oldTarget).catch(() => {});

  const st = pack.stats;
  const modeDesc = reusedParked
    ? `增量切回已停泊会话（补充离开期间 ${st.includedTurns} 轮增量）`
    : `新会话全量交接${deltaFallbackNotice}`;

  const extraTags = [
    spawnedModel || opts.model || '',
    spawnedEffort || (!spawnedModel && opts.effort) ? `effort=${spawnedEffort || opts.effort}` : '',
    normalizedPerm ? `perm=${normalizedPerm}` : '',
  ].filter(Boolean);
  const targetMeta = extraTags.length > 0 ? `${toProvider} / ${extraTags.join(', ')}` : toProvider;

  const summaryLines = [
    `已在当前 Thread 原地切换：\`${oldTarget}\` (${oldProvider}) → \`${toTarget}\` (${targetMeta})。`,
    `- 方式：${modeDesc}（旧会话 \`${oldTarget}\` 已停泊保留，未销毁）`,
    `- 上下文来源：${formatHandoffSourceLabel(st.sourceKind)}${st.hadCompactionSummary ? '（含最新原生压缩摘要）' : ''}，纳入 ${st.includedTurns}/${st.totalTurns} 轮（约 ~${st.approxTokens} tokens）`,
    `- 交接文件：\`${pack.handoffFile}\``,
    '- 你直接在这个 Thread 发下一条消息时，新模型会自动先读取交接文件再接着干活。',
  ];

  if (bootedInfo?.status?.state === 'blocked') {
    const blockedSnap =
      typeof hc.read === 'function' ? await hc.read(toTarget, 30).catch(() => ({ text: '' })) : { text: '' };
    const blockedPayload = buildBlockedDialogPayload({
      target: toTarget,
      info: bootedInfo,
      screenText: blockedSnap?.text || '',
      hadIncomingMessage: false,
    });
    summaryLines.push('', blockedPayload.text);
    return {
      text: summaryLines.join('\n'),
      cardSpec: blockedPayload.cardSpec,
    };
  }

  return summaryLines.join('\n');
}

function buildProviderSwitchModalFields({ providerKey, oldTarget, oldProvider, parked, config = {} }) {
  const catalog = getProviderCatalog(providerKey, config);
  const fields = [];
  if (catalog.models.length >= 2) {
    fields.push({
      type: 'radio_group',
      fieldId: `switch_${providerKey}_model`,
      label: `选择模型（不选则默认 ${catalog.defaultModelLabel || catalog.defaultModel}）`,
      options: catalog.models.map((m) => ({
        value: m.value,
        label: m.label,
        ...(m.description ? { description: m.description } : {}),
      })),
    });
  } else {
    fields.push({
      type: 'input',
      fieldId: `switch_${providerKey}_model`,
      label: '模型型号（可选，留空用默认）',
      placeholder: catalog.defaultModel || '留空用默认',
      maxLength: 100,
    });
  }

  const reuseDesc =
    parked?.target && parked.target !== oldTarget
      ? `优先增量切回停泊会话 ${parked.target}`
      : '优先增量切回停泊会话（首次自动新开）';

  fields.push(
    {
      type: 'select',
      fieldId: `switch_${providerKey}_effort`,
      label: '思考强度（可选，不选则用默认）',
      options: catalog.efforts,
    },
    {
      type: 'select',
      fieldId: `switch_${providerKey}_perm`,
      label: '权限模式（可选，不选则保持预设默认）',
      options: PERM_OPTIONS,
    },
    {
      type: 'select',
      fieldId: `switch_${providerKey}_mode`,
      label:
        providerKey === oldProvider
          ? '会话方式（当前已在用该平台，同家重开建议选新开空白）'
          : '会话方式（可选，不选则优先增量切回）',
      options: [
        { value: 'reuse', label: reuseDesc },
        { value: 'fresh', label: '强制新开空白会话（灌入最新交接）' },
      ],
    }
  );
  return fields;
}

/**
 * Build a mobile-friendly native Kylon UI card for switching the current thread's
 * model: pick provider first -> instant provider-specific modal with curated models,
 * reasoning effort, permission mode, and reuse vs fresh session.
 */
export function buildSwitchCardSpec({ oldTarget, oldProvider = 'unknown', route = {}, config = {} } = {}) {
  const presets = config?.spawnPresets || {};
  const presetKeys = Object.keys(presets).length > 0 ? Object.keys(presets) : ['agy', 'claude', 'codex'];
  const parkedMap = route?.providerSessions || {};

  // Order alternate providers first so switching away from the current provider is the top tap
  const orderedKeys = [
    ...presetKeys.filter((k) => k !== oldProvider),
    ...presetKeys.filter((k) => k === oldProvider),
  ].slice(0, 3);

  const actions = orderedKeys.map((key, idx) => {
    const meta = PROVIDER_DISPLAY[key] || {
      label: presets[key]?.label || key,
      desc: `切换到 ${presets[key]?.label || key}`,
    };
    const catalog = getProviderCatalog(key, config);
    const defaultLabel = catalog.defaultModelLabel || catalog.defaultModel || '默认模型';
    const parked = parkedMap[key];
    const isPrimary = idx === 0;
    let shortDesc = `默认 ${defaultLabel}，自动携带原生上下文`;
    if (key === oldProvider) {
      shortDesc = `当前平台；可重开或更换型号/强度/权限`;
    } else if (parked?.target && parked.target !== oldTarget) {
      shortDesc = `已有停泊会话 ${parked.target}，默认增量切回`;
    }
    return {
      type: 'button',
      actionId: `switch_provider_${key}`,
      label: meta.label,
      style: isPrimary ? 'primary' : 'secondary',
      ...(isPrimary ? { description: shortDesc } : {}),
      input: {
        presentation: 'modal',
        title: `切换到 ${meta.label}`,
        description: `当前会话：${oldTarget}（${oldProvider}）。按顺序选模型（默认 ${defaultLabel}）、思考强度、权限与会话方式。`,
        submitLabel: '确认切换模型',
        fields: buildProviderSwitchModalFields({
          providerKey: key,
          oldTarget,
          oldProvider,
          parked,
          config,
        }),
      },
    };
  });

  actions.push({ type: 'button', actionId: 'switch_preview', label: '仅预演交接质量', style: 'secondary' });

  const lead = `切换当前线程的底层模型（当前：${oldTarget} / ${oldProvider}）：先选目标平台，点开即选该平台专属模型与参数（随时可操作，未提交前保持当前会话不变）。`;
  const blocks = [{ type: 'markdown', content: lead }];

  const fallbackText =
    `切换当前线程的底层模型（当前：${oldTarget} / ${oldProvider}）。` +
    `先选平台：${orderedKeys.map((k) => PROVIDER_DISPLAY[k]?.label || presets[k]?.label || k).join(' / ')}，` +
    '点开后按顺序选该平台模型、思考强度、权限模式与复用方式；或点「仅预演交接质量」只预览不切换。';

  return { blocks, actions, fallbackText };
}

function unescapeInteractionString(val) {
  return String(val || '')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .trim();
}

function extractInteractionField(raw, fieldId) {
  const escaped = fieldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Kylon Interaction summaries do NOT escape raw `"` inside user-entered text/textarea values,
  // e.g. `new_agy_task="...按"多火、多容易传播"排序..."`. Match up to the closing `"` that is
  // followed by the next field assignment (`; fieldId=` / `, fieldId=`), the card section footer, or end-of-string.
  const knownSiblingBoundary =
    '(?:\\s*(?:[;,]\\s*(?:(?:new|lobby|switch|handover|menu|open_session)_[a-z0-9_]+|[a-zA-Z][a-zA-Z0-9_]{1,40})\\s*=|\\n\\nUI card content:|\\r?\\n\\s*$|\\s*$))';
  const boundaryQuoted = raw.match(
    new RegExp(`(?:"?${escaped}"?)\\s*(?:=|:)\\s*"([\\s\\S]*?)"(?=${knownSiblingBoundary})`)
  );
  if (boundaryQuoted) return unescapeInteractionString(boundaryQuoted[1]);

  const quoted = raw.match(new RegExp(`(?:"?${escaped}"?)\\s*(?:=|:)\\s*"((?:[^"\\\\]|\\\\.)*)"`, 's'));
  if (quoted) return unescapeInteractionString(quoted[1]);
  const bare = raw.match(new RegExp(`\\b${escaped}\\s*=\\s*([^,;\\s\\n]+)`));
  if (bare) return bare[1].trim();
  return '';
}

/**
 * Parse a Kylon UI card submission from the `!switch` selection card
 * (supports both per-provider modal cards and legacy single-form switch cards).
 */
export function parseSwitchCardInteraction(userText) {
  const raw = String(userText || '');
  const interactionMatch = raw.match(/Interaction:[\s\S]*/i);
  if (!interactionMatch) return null;
  const interactionText = interactionMatch[0];
  const isSwitchCard =
    /切换当前线程的底层模型|switch_(?:provider|effort|perm|mode|model|confirm|preview|cancel|agy|claude|codex)|确认切换模型|仅预演交接质量/.test(
      raw
    );
  if (!isSwitchCard) return null;

  // Match button clicks strictly inside the `Interaction:` payload (never the card summary text!)
  if (/clicked\s+"?[^"\n]*暂不切换|switch_cancel/i.test(interactionText)) {
    return { action: 'cancel' };
  }
  if (/clicked\s+"?[^"\n]*仅预演交接质量|switch_preview/i.test(interactionText)) {
    return { action: 'preview' };
  }

  // New per-provider modal flow (`switch_provider_<p>` + `switch_<p>_*`)
  const modalProvider = detectProviderFromButtonClick(interactionText, 'switch');
  if (modalProvider && !/switch_provider\s*=/.test(interactionText)) {
    const scope = `switch_${modalProvider}`;
    return {
      action: 'confirm',
      provider: modalProvider,
      model: extractInteractionField(interactionText, `${scope}_model`),
      effort: extractInteractionField(interactionText, `${scope}_effort`),
      permission: extractInteractionField(interactionText, `${scope}_perm`),
      mode: extractInteractionField(interactionText, `${scope}_mode`),
    };
  }

  // Legacy single-form switch card (`switch_confirm` + `switch_provider=...`)
  if (/clicked\s+"?[^"\n]*确认切换模型|switch_confirm/i.test(interactionText)) {
    return {
      action: 'confirm',
      provider: extractInteractionField(interactionText, 'switch_provider'),
      effort: extractInteractionField(interactionText, 'switch_effort'),
      permission: extractInteractionField(interactionText, 'switch_perm'),
      mode: extractInteractionField(interactionText, 'switch_mode'),
      model: extractInteractionField(interactionText, 'switch_model'),
    };
  }
  return null;
}

/**
 * Handle a submitted `!switch` native Kylon UI card directly without waking any LLM.
 */
export async function handleSwitchCardInteraction(
  userText,
  { route, config, hc, parsed, watchStore = defaultWatchStore, handoffOptions = {} } = {}
) {
  const sub = parseSwitchCardInteraction(userText);
  if (!sub) return null;
  if (!route?.target) {
    return '当前线程未绑定本机会话，无法执行模型切换。';
  }

  if (sub.action === 'cancel') {
    return `已取消模型切换，继续使用当前会话 \`${route.target}\`。`;
  }

  if (sub.action === 'preview') {
    return handleSwitchCommand({
      args: ['preview'],
      route,
      config,
      hc,
      parsed,
      watchStore,
      handoffOptions,
    });
  }

  if (!sub.provider) {
    return '未选择目标模型，请重新发送 `!switch` 选择目标模型后再确认切换。';
  }

  const args = [sub.provider];
  if (sub.model) args.push('--model', sub.model);
  if (sub.effort && sub.effort !== 'default') args.push('--effort', sub.effort);
  if (sub.permission && sub.permission !== 'default') args.push('--perm', sub.permission);
  if (sub.mode === 'fresh') args.push('--fresh');

  return handleSwitchCommand({
    args,
    route,
    config,
    hc,
    parsed,
    watchStore,
    handoffOptions,
    fromCard: true,
  });
}

/**
 * Detect non-blocking CLI inline feedback surveys (e.g., Antigravity's
 * "How's the CLI experience so far? ... [0] Skip") that intercept keystrokes
 * when pasted into the terminal via `hc send`. Strictly excludes permission,
 * trust, or confirmation prompts.
 */
export function hasTransientCliSurvey(screenText) {
  const lines = String(screenText || '').split(/\r?\n/).slice(-14).join('\n');
  return /How's the CLI experience so far\?/i.test(lines) && /\[0\]\s*Skip/i.test(lines);
}

async function waitUntilIdleOrBlocked({
  target,
  config,
  hc,
  signal,
  firstSendText = null,
  beforeText = '',
  beforeStatusMsg = '',
  deadlineMs = null,
  turnStartedMs = 0,
  stopWhenPromptIdle = false,
  knownTranscriptPath = '',
  forceSend = false,
  beforeTurn = null,
  beforeStatusMs = null,
}) {
  const totalBudgetSeconds = (config.waitChunkSeconds || 90) * (config.maxWaitRounds || 6);
  const checkStepSeconds =
    Number(config.earlyReplyCheckSeconds) > 0
      ? Math.min(Number(config.earlyReplyCheckSeconds), config.waitChunkSeconds || 90)
      : config.waitChunkSeconds || 90;
  const maxChecks = Math.max(1, Math.ceil(totalBudgetSeconds / checkStepSeconds));
  const enableEarlyReplyCheck = Number(config.earlyReplyCheckSeconds) > 0 && firstSendText !== null;

  let latestInfo = null;
  let waitedChecks = 0;
  let lastCandidateReply = '';
  let lastCandidateTranscriptPath = '';
  let stableTicks = 0;

  while (waitedChecks < maxChecks) {
    if (signal?.aborted) {
      return { cancelled: true, latestInfo };
    }
    if (deadlineMs && waitedChecks > 0 && Date.now() >= deadlineMs) {
      break;
    }

    const stepTimeout = deadlineMs
      ? Math.max(1, Math.min(checkStepSeconds, Math.ceil((deadlineMs - Date.now()) / 1000)))
      : checkStepSeconds;

    waitedChecks++;
    let waitResult;
    try {
      if (waitedChecks === 1 && firstSendText !== null) {
        waitResult = await hc.send(target, firstSendText, {
          force: forceSend,
          wait: true,
          timeoutSeconds: stepTimeout,
          signal,
        });
      } else {
        waitResult = await hc.wait(target, {
          timeoutSeconds: stepTimeout,
          signal,
        });
      }
    } catch (err) {
      if (signal?.aborted) {
        return { cancelled: true, latestInfo };
      }
      throw err;
    }

    latestInfo = await hc.get(target);
    const statusState = latestInfo.status?.state || 'idle';

    if (statusState === 'blocked' || statusState === 'error') {
      if (statusState === 'blocked' && typeof hc.read === 'function') {
        const snap = await hc.read(target, 35).catch(() => ({ text: '' }));
        if (isPassiveBlockedStatus(latestInfo, snap?.text || '')) {
          // If `--force --wait` returned before the CLI started processing the new prompt
          // (turn & status_ms unchanged), pause briefly and continue waiting for the new turn.
          const unchangedBeforeTurn =
            forceSend &&
            firstSendText !== null &&
            waitedChecks <= 2 &&
            typeof beforeTurn === 'number' &&
            typeof latestInfo?.turn === 'number' &&
            latestInfo.turn === beforeTurn &&
            (beforeStatusMs == null || latestInfo.status_ms === beforeStatusMs);
          if (unchangedBeforeTurn) {
            await new Promise((r) => setTimeout(r, 1200));
            continue;
          }
          return {
            cancelled: false,
            latestInfo,
            statusState: 'done',
            passiveBlocked: true,
            waitedSeconds: waitedChecks * checkStepSeconds,
          };
        }
      }
      return {
        cancelled: false,
        latestInfo,
        statusState,
        waitedSeconds: waitedChecks * checkStepSeconds,
      };
    }

    const effectiveWait = waitResult?.wait || waitResult;
    const timedOut =
      effectiveWait?.reason === 'timeout' ||
      effectiveWait?.ended === false ||
      statusState === 'working';
    if (!timedOut || statusState !== 'working') {
      return {
        cancelled: false,
        latestInfo,
        statusState,
        waitedSeconds: waitedChecks * checkStepSeconds,
      };
    }

    // Queue-wait fast exit: if the prior turn's foreground prompt returned to idle while only
    // background shells/subagents remain running, stop queueing and dispatch the next message now!
    if (stopWhenPromptIdle && typeof hc.read === 'function') {
      try {
        const snap = await hc.read(target, 30);
        if (isForegroundPromptIdle(snap?.text || '')) {
          return {
            cancelled: false,
            latestInfo,
            statusState: 'done',
            waitedSeconds: waitedChecks * checkStepSeconds,
          };
        }
      } catch {
        // Ignore transient read error
      }
    }

    // Early settled-reply detection: if Chief already printed a full reply (or KYLON_CARD)
    // and stopped spinning in foreground while background subagents/tasks keep status="working",
    // deliver the reply immediately instead of blocking until timeout.
    // Never pass `afterStatusMsg` here: OSC 7501 status-bar text is a live progress label, not a reply.
    if (enableEarlyReplyCheck && typeof hc.read === 'function') {
      try {
        const snap = await hc.read(target, config.readHistoryLines || 200);
        const screenText = snap?.text || '';
        const spinnerActive = hasActiveForegroundSpinner(screenText);
        const isClaude = latestInfo?.status?.app === 'claude-code';
        const promptIdle = isForegroundPromptIdle(screenText);
        // Prefer the native CLI JSONL transcript (Claude Code / Antigravity / Codex) so replies
        // are clean, untruncated Markdown without terminal chrome; fall back to `hc read` when
        // no native transcript is available.
        let candidate = '';
        let candidateTranscriptPath = '';
        if (!spinnerActive && (!isClaude || promptIdle)) {
          let nativeRes = await readNativeTurnReplyWithMeta(latestInfo, {
            sentText: firstSendText,
            minTimestampMs: turnStartedMs ? turnStartedMs - 5000 : 0,
            requireSettled: !isClaude,
            knownTranscriptPath,
          }).catch(() => ({ reply: '', transcriptPath: null, settled: false, foundUserTurn: false }));
          if (!nativeRes.reply && !nativeRes.foundUserTurn && turnStartedMs > 0) {
            nativeRes = await readNativeTurnReplyWithMeta(latestInfo, {
              minTimestampMs: turnStartedMs - 2000,
              requireSettled: !isClaude,
              knownTranscriptPath: nativeRes.transcriptPath || knownTranscriptPath,
            }).catch(() => ({ reply: '', transcriptPath: nativeRes.transcriptPath || null, settled: false, foundUserTurn: false }));
          }
          candidate = nativeRes.reply || '';
          candidateTranscriptPath = nativeRes.transcriptPath || '';
          const nativeUnsettled =
            Boolean(nativeRes.transcriptPath) && Boolean(nativeRes.foundUserTurn) && !nativeRes.settled;
          if (!candidate && !nativeUnsettled) {
            candidate = extractNewReply({
              beforeText,
              afterText: screenText,
              sentText: firstSendText,
              beforeStatusMsg: '',
              afterStatusMsg: '',
            });
          }
        }

        if (!spinnerActive && candidate && candidate.length >= 4) {
          if (candidate === lastCandidateReply) {
            stableTicks++;
          } else {
            lastCandidateReply = candidate;
            lastCandidateTranscriptPath = candidateTranscriptPath;
            stableTicks = 1;
          }
          const hasCard = extractRichUiDirectives(candidate).cardSpecs.length > 0;
          const requiredStableTicks = promptIdle || hasCard ? 2 : 3;
          if (stableTicks >= requiredStableTicks) {
            return {
              cancelled: false,
              earlySettled: true,
              settledReply: candidate,
              transcriptPath: lastCandidateTranscriptPath,
              latestInfo,
              statusState: 'working',
              waitedSeconds: waitedChecks * checkStepSeconds,
            };
          }
        } else {
          lastCandidateReply = '';
          lastCandidateTranscriptPath = '';
          stableTicks = 0;
        }
      } catch {
        // Ignore transient hc.read failure and continue waiting
      }
    }
  }

  return {
    cancelled: false,
    latestInfo,
    statusState: latestInfo?.status?.state || 'working',
    waitedSeconds: waitedChecks * checkStepSeconds,
  };
}

/**
 * Forward a human message to the routed herdr-core Chief with preempt-safe FIFO queueing:
 * - If Kylon preempts Turn 1 with `session/cancel` when Msg 2 arrives, Turn 1 settles immediately
 *   WITHOUT killing the running `hc` turn, keeping `.state/<target>.json` intact.
 * - Turn 2 immediately sees `status.state === 'working'`:
 *     - Normal message (default Queue): marks Msg 2 ⏰, waits for Msg 1 to finish, collects Msg 1's
 *       reply and marks Msg 1 ✅, then transitions Msg 2 ⏰ -> 👀 -> ✅ and returns both replies.
 *     - `!now <task>` (Send Now): marks Msg 2 🔥, runs `hc interrupt` to stop Msg 1 right away,
 *       then runs `<task>` immediately (👀 -> ✅).
 */
export async function forwardToChief({
  userText,
  parsed,
  route,
  config,
  hc,
  feedback,
  signal,
  stateStore = defaultStateStore,
  watchStore = defaultWatchStore,
  watermarkStore = defaultWatermarkStore,
  spawnWatcher = null,
}) {
  const rawTrimmed = String(userText || '').trim();
  const isNowCommand = /^!now\s+/i.test(rawTrimmed);
  const cleanPrompt = rawTrimmed.replace(/^!now\s+/i, '').trim();

  const applyAdoptedTarget = async (newTarget, adoptedInfo) => {
    if (!newTarget || newTarget === route.target) return;
    const oldTarget = route.target;
    route = { ...route, target: newTarget };
    if (config?.configPath && route?.match?.roomId) {
      await upsertRoute(config.configPath, {
        roomId: route.match.roomId,
        roomName: route.match.roomName || parsed?.roomName,
        threadRootId: route.match.threadRootId,
        target: newTarget,
        title: route.title,
        description: `Session thread for ${newTarget}`,
      }).catch(() => {});
    }
    if (watermarkStore) {
      const oldWm = await watermarkStore.read(oldTarget).catch(() => null);
      const existingNewWm = await watermarkStore.read(newTarget).catch(() => null);
      if (oldWm && !existingNewWm) {
        await watermarkStore
          .write(newTarget, {
            ...(oldWm.resumeMeta ? { resumeMeta: oldWm.resumeMeta } : {}),
            ...(oldWm.transcriptPath ? { transcriptPath: oldWm.transcriptPath } : {}),
            ...(typeof adoptedInfo?.created_ms === 'number'
              ? { transcriptCreatedMs: adoptedInfo.created_ms }
              : {}),
          })
          .catch(() => {});
      }
    }
  };

  let info;
  try {
    info = await hc.get(route.target);
  } catch (err) {
    if (route.handedOverTo?.threadRootId) {
      const nextLink = formatThreadLink({
        workspaceId: parsed?.workspaceId,
        roomId: parsed?.roomId || route.match?.roomId,
        threadRootId: route.handedOverTo.threadRootId,
        label: route.handedOverTo.title || route.handedOverTo.target,
      });
      return {
        text: `会话 \`${route.target}\` 已结束，并已交接给新会话 ${nextLink}。请移步新线程继续对话。`,
        stopReason: 'end_turn',
      };
    }
    const recoveryProject = resolveProject(config, parsed);
    const missingRecovery = await attemptRestartRecovery({
      target: route.target,
      info: null,
      missingSlot: true,
      route,
      project: recoveryProject,
      config,
      hc,
      watermarkStore,
    }).catch(() => ({ recovered: false }));
    if (missingRecovery?.recovered && missingRecovery.info) {
      if (missingRecovery.adoptedTarget) {
        await applyAdoptedTarget(missingRecovery.adoptedTarget, missingRecovery.info);
      }
      info = missingRecovery.info;
    } else if (
      missingRecovery?.reason === 'launch_failed' ||
      missingRecovery?.reason === 'boot_timeout'
    ) {
      return {
        text: missingRecovery.message,
        stopReason: 'end_turn',
      };
    } else {
      return {
        text: `本机 herdr-core 中未找到目标会话 \`${route.target}\`（${err.message}）。请确认该 Chief 已启动，或发 \`!status\` 检查。`,
        stopReason: 'end_turn',
      };
    }
  }

  if (info.state !== 'live' && route.handedOverTo?.threadRootId) {
    const nextLink = formatThreadLink({
      workspaceId: parsed?.workspaceId,
      roomId: parsed?.roomId || route.match?.roomId,
      threadRootId: route.handedOverTo.threadRootId,
      label: route.handedOverTo.title || route.handedOverTo.target,
    });
    return {
      text: `会话 \`${route.target}\` 已结束（state=${info.state}），并已交接给新会话 ${nextLink}。请移步新线程继续对话。`,
      stopReason: 'end_turn',
    };
  }

  // Host/daemon reboot self-healing: never type human prose into a bare login shell (`zsh`)
  // or fail silently on `stopped_by_restart`; automatically resume the saved CLI session first.
  if (needsRestartRecovery(info)) {
    const recoveryProject = resolveProject(config, parsed) || resolveProjectByCwd(config, info?.cwd || '');
    const recovery = await attemptRestartRecovery({
      target: route.target,
      info,
      route,
      project: recoveryProject,
      config,
      hc,
      watermarkStore,
    });
    if (!recovery.recovered) {
      return {
        text:
          recovery.message ||
          `目标会话 \`${route.target}\` 当前不可用（state=${info.state}），未送达消息。`,
        stopReason: 'end_turn',
      };
    }
    if (recovery.adoptedTarget) {
      await applyAdoptedTarget(recovery.adoptedTarget, recovery.info);
    }
    info = recovery.info;
  }

  if (info.state !== 'live') {
    return {
      text: `目标会话 \`${route.target}\` 当前不是运行状态（state=${info.state}），无法送达消息。`,
      stopReason: 'end_turn',
    };
  }

  // Generic blocked-dialog guard: never throw raw `hc send` JSON error when any CLI session
  // is paused on an interactive permission/confirmation dialog; show the dialog + 1-tap card.
  // Isolated CLI compatibility: if `herdr-core` reports a passive non-blocking banner as `blocked`
  // while the foreground prompt is genuinely idle (e.g. Antigravity's `1 artifact · /artifact to review`),
  // proceed normally with `hc send --force` instead of trapping the user in a fake approval loop.
  let forceSend = false;
  if (info.status?.state === 'blocked' && !isNowCommand) {
    const blockedSnap =
      typeof hc.read === 'function'
        ? await hc.read(route.target, 35).catch(() => ({ text: '' }))
        : { text: '' };
    if (isPassiveBlockedStatus(info, blockedSnap?.text || '')) {
      forceSend = true;
    } else {
      const blockedKey = Number(info.status_ms) || 1;
      await watermarkStore?.write(route.target, { lastBlockedStatusMs: blockedKey }).catch(() => {});
      const payload = buildBlockedDialogPayload({
        target: route.target,
        info,
        screenText: blockedSnap?.text || '',
        hadIncomingMessage: true,
      });
      return {
        text: payload.text,
        extraCards: [payload.cardSpec],
        stopReason: 'end_turn',
      };
    }
  }

  // Doorbell-only mode: fire-and-forget wakeup
  if (route.mode === 'doorbell') {
    await feedback?.markWorking(parsed, rawTrimmed);
    await hc.send(route.target, cleanPrompt, forceSend ? { force: true } : undefined);
    return {
      text: `已唤醒 \`${route.target}\`。`,
      silent: true,
      stopReason: 'end_turn',
    };
  }

  const collectedReplies = [];
  // Enforce a single wall-clock budget across queue wait + execution so Kylon's 15-min provider_timeout can never fire
  const maxTotalTurnSeconds = Math.min(Number(config.maxTotalTurnSeconds) || 480, 600);
  const turnDeadlineMs = Date.now() + maxTotalTurnSeconds * 1000;
  const saved = await stateStore.read(route.target);
  let isCurrentlyWorking = info.status?.state === 'working';

  // If Chief's foreground prompt is genuinely idle (`? for shortcuts` with no foreground
  // spinner — or watch ticket active with no foreground spinner), background tasks alone
  // should NOT block the user's next message in the ⏰ queue!
  if (isCurrentlyWorking && !isNowCommand && typeof hc.read === 'function') {
    try {
      const snap = await hc.read(route.target, 30);
      const screenTail = snap?.text || '';
      const promptIdle = isForegroundPromptIdle(screenTail);
      const existingWatch = watchStore ? await watchStore.read(route.target) : null;
      if (
        promptIdle ||
        (existingWatch?.reason === 'background_subagent' && !hasActiveForegroundSpinner(screenTail))
      ) {
        isCurrentlyWorking = false;
      }
    } catch {
      // Keep conservative queueing if read fails
    }
  }

  // Case A: `!now <task>` while Chief is working -> interrupt immediately (🔥)
  if (isNowCommand && isCurrentlyWorking) {
    const nowCtx = (await feedback?.markInterrupting(parsed, rawTrimmed)) || parsed;
    if (saved.inFlight?.ctx) {
      await feedback?.clearWorking(saved.inFlight.ctx);
    }
    await stateStore.clear(route.target);
    await watchStore?.clear(route.target);
    await hc.interrupt(route.target);
    // Briefly wait for Chief to finish unwinding the interrupted turn before sending the new prompt
    await hc.wait(route.target, { timeoutSeconds: 15, signal }).catch(() => {});
    parsed = nowCtx;
    info = await hc.get(route.target);
  } else if (isCurrentlyWorking) {
    // Case B: Normal message while Chief is busy -> TRUE QUEUE (⏰), let in-flight turn finish!
    const queuedCtx = (await feedback?.markQueued(parsed, rawTrimmed)) || parsed;
    parsed = queuedCtx;

    // Persist this queued item in case a 3rd message arrives and preempts Turn 2 too
    const nextQueue = [...saved.queue];
    if (!nextQueue.some((q) => q.ctx?.triggerMessageId && q.ctx.triggerMessageId === queuedCtx?.triggerMessageId)) {
      nextQueue.push({ prompt: cleanPrompt, rawText: rawTrimmed, ctx: queuedCtx });
    }
    await stateStore.write(route.target, { inFlight: saved.inFlight, queue: nextQueue });

    // Cap queue wait to <= 3 min (and <= half of total turn budget) AND exit immediately if foreground prompt idles
    const queueBudgetSeconds = Math.min(180, Math.max(30, Math.floor((turnDeadlineMs - Date.now()) / 2000)));
    const waitInFlight = await waitUntilIdleOrBlocked({
      target: route.target,
      config: {
        ...config,
        maxWaitRounds: Math.min(config.maxWaitRounds || 6, 3),
      },
      hc,
      signal,
      deadlineMs: Date.now() + queueBudgetSeconds * 1000,
      stopWhenPromptIdle: true,
    });

    if (waitInFlight.cancelled) {
      // Preempted by a 3rd message — keep inFlight & queue intact for the next turn!
      return { text: '', silent: true, stopReason: 'cancelled' };
    }

    // Recover and complete the finished in-flight turn ONLY if it actually finished
    // (never grab a half-finished mid-tool sentence when queue wait hits its 3-min cap while still working)
    const latestState = await stateStore.read(route.target);
    if (latestState.inFlight && waitInFlight.statusState !== 'working') {
      const doneSnap = await hc.read(route.target, config.readHistoryLines);
      const prevInfo = waitInFlight.latestInfo || info;
      const prevWm = await watermarkStore?.read(route.target).catch(() => null);
      const nativePrev = await readNativeTurnReplyWithMeta(prevInfo, {
        sentText: latestState.inFlight.sentText || '',
        minTimestampMs: (latestState.inFlight.startedAt || 0) - 5000,
        knownTranscriptPath: getKnownTranscriptPath(prevWm, prevInfo),
      }).catch(() => ({ reply: '', transcriptPath: null }));
      const prevReply =
        nativePrev.reply ||
        extractNewReply({
          beforeText: latestState.inFlight.beforeText || '',
          afterText: doneSnap.text || '',
          sentText: latestState.inFlight.sentText || '',
          beforeStatusMsg: latestState.inFlight.beforeStatusMsg || '',
          afterStatusMsg: waitInFlight.latestInfo?.status?.msg || '',
        });
      await feedback?.markDone(latestState.inFlight.ctx);
      if (prevReply) {
        collectedReplies.push({ label: '上一条已完成', text: prevReply });
      }
      await stateStore.write(route.target, { inFlight: null, queue: latestState.queue });
    }

    if (waitInFlight.statusState === 'blocked') {
      const blockedInfo = waitInFlight.latestInfo || info;
      const blockedKey = Number(blockedInfo?.status_ms) || 1;
      await watermarkStore?.write(route.target, { lastBlockedStatusMs: blockedKey }).catch(() => {});
      const blockedSnap = await hc.read(route.target, 35).catch(() => ({ text: '' }));
      const payload = buildBlockedDialogPayload({
        target: route.target,
        info: blockedInfo,
        screenText: blockedSnap?.text || '',
        hadIncomingMessage: true,
      });
      return {
        text: payload.text,
        extraCards: [payload.cardSpec],
        stopReason: 'end_turn',
      };
    }

    // Drain any earlier queued messages before running the current one
    const afterPrev = await stateStore.read(route.target);
    const itemsToRun = afterPrev.queue.length > 0
      ? afterPrev.queue
      : [{ prompt: cleanPrompt, rawText: rawTrimmed, ctx: parsed }];

    const collectedExtraCards = [];
    for (let idx = 0; idx < itemsToRun.length; idx++) {
      const item = itemsToRun[idx];
      const remainingQueue = itemsToRun.slice(idx + 1);
      const runResult = await executeSingleTurn({
        prompt: item.prompt,
        rawText: item.rawText,
        ctx: item.ctx,
        remainingQueue,
        route,
        config,
        hc,
        feedback,
        signal,
        stateStore,
        watchStore,
        watermarkStore,
        spawnWatcher,
        deadlineMs: turnDeadlineMs,
      });

      if (runResult.cancelled) {
        return { text: '', silent: true, stopReason: 'cancelled' };
      }
      if (runResult.blockedText) {
        return {
          text: runResult.blockedText,
          ...(runResult.blockedCard ? { extraCards: [runResult.blockedCard] } : {}),
          stopReason: 'end_turn',
        };
      }
      if (Array.isArray(runResult.extraCards) && runResult.extraCards.length > 0) {
        collectedExtraCards.push(...runResult.extraCards);
      }
      collectedReplies.push({
        label: idx === itemsToRun.length - 1 ? '本条回复' : `排队第 ${idx + 1} 条`,
        text: runResult.text,
      });
    }

    await stateStore.clear(route.target);
    const combined =
      collectedReplies.length === 1
        ? collectedReplies[0].text
        : collectedReplies.map((r) => `【${r.label}】\n${r.text}`).join('\n\n');

    return {
      text: combined,
      ...(collectedExtraCards.length > 0 ? { extraCards: collectedExtraCards } : {}),
      stopReason: 'end_turn',
    };
  } else if (saved.inFlight) {
    // Edge case: Chief finished Msg 1 right between Turn 1 cancel and Turn 2 start!
    const doneSnap = await hc.read(route.target, config.readHistoryLines);
    const prevWm = await watermarkStore?.read(route.target).catch(() => null);
    const nativePrev = await readNativeTurnReplyWithMeta(info, {
      sentText: saved.inFlight.sentText || '',
      minTimestampMs: (saved.inFlight.startedAt || 0) - 5000,
      knownTranscriptPath: getKnownTranscriptPath(prevWm, info),
    }).catch(() => ({ reply: '', transcriptPath: null }));
    const prevReply =
      nativePrev.reply ||
      extractNewReply({
        beforeText: saved.inFlight.beforeText || '',
        afterText: doneSnap.text || '',
        sentText: saved.inFlight.sentText || '',
        beforeStatusMsg: saved.inFlight.beforeStatusMsg || '',
        afterStatusMsg: forceSend ? '' : (info.status?.msg || ''),
      });
    const alreadyDeliveredByWatchd =
      prevWm &&
      ((typeof prevWm.lastDeliveredTurn === 'number' &&
        typeof info?.turn === 'number' &&
        prevWm.lastDeliveredTurn >= info.turn) ||
        (prevReply && String(prevWm.lastDeliveredReply || '').trim() === prevReply.trim()));
    await feedback?.markDone(saved.inFlight.ctx);
    if (prevReply && !alreadyDeliveredByWatchd) {
      collectedReplies.push({ label: '上一条已完成', text: prevReply });
    }
    await stateStore.write(route.target, { inFlight: null, queue: saved.queue });
  }

  // Normal immediate execution path (Chief is idle/done)
  const runResult = await executeSingleTurn({
    prompt: cleanPrompt,
    rawText: rawTrimmed,
    ctx: parsed,
    remainingQueue: [],
    route,
    config,
    hc,
    feedback,
    signal,
    stateStore,
    watchStore,
    watermarkStore,
    spawnWatcher,
    deadlineMs: turnDeadlineMs,
    forceSend,
  });

  if (runResult.cancelled) {
    return { text: '', silent: true, stopReason: 'cancelled' };
  }
  if (runResult.blockedText) {
    return {
      text: runResult.blockedText,
      ...(runResult.blockedCard ? { extraCards: [runResult.blockedCard] } : {}),
      stopReason: 'end_turn',
    };
  }

  await stateStore.clear(route.target);
  collectedReplies.push({ label: '本条回复', text: runResult.text });

  const combined =
    collectedReplies.length === 1
      ? collectedReplies[0].text
      : collectedReplies.map((r) => `【${r.label}】\n${r.text}`).join('\n\n');

  return {
    text: combined,
    ...(Array.isArray(runResult.extraCards) && runResult.extraCards.length > 0
      ? { extraCards: runResult.extraCards }
      : {}),
    stopReason: 'end_turn',
  };
}

async function executeSingleTurn({
  prompt,
  rawText,
  ctx,
  remainingQueue,
  route,
  config,
  hc,
  feedback,
  signal,
  stateStore,
  watchStore = defaultWatchStore,
  watermarkStore = defaultWatermarkStore,
  spawnWatcher = null,
  deadlineMs = null,
  forceSend = false,
}) {
  // Clear any prior background watch ticket so herdr-watchd never races this live turn
  await watchStore?.clear(route.target);

  // Lazy context-handoff injection: arm on the first turn after `!switch`
  const activePendingHandoff =
    route?.pendingHandoff &&
    route.pendingHandoff.handoffFile &&
    route.pendingHandoff.toTarget === route.target
      ? route.pendingHandoff
      : null;
  const effectivePrompt = activePendingHandoff
    ? formatLazyHandoffPrompt({ pendingHandoff: activePendingHandoff, userPrompt: prompt })
    : prompt;
  const consumePendingHandoff = async () => {
    if (!activePendingHandoff) return;
    route.pendingHandoff = null;
    if (config?.configPath) {
      await clearRoutePendingHandoff(config.configPath, {
        roomId: ctx?.roomId || route.match?.roomId,
        threadRootId: ctx?.threadRootId || route.match?.threadRootId || null,
        expectedTarget: route.target,
      }).catch(() => {});
    }
  };

  const beforeInfo = await hc.get(route.target);
  let beforeSnap = await hc.read(route.target, config.readHistoryLines);
  let beforeText = beforeSnap.text || '';
  if (hasTransientCliSurvey(beforeText) && typeof hc.keys === 'function') {
    await hc.keys(route.target, ['0']).catch(() => {});
    await new Promise((r) => setTimeout(r, 350));
    beforeSnap = await hc.read(route.target, config.readHistoryLines).catch(() => beforeSnap);
    beforeText = beforeSnap?.text || beforeText;
  }
  const turnProject = resolveProject(config, ctx) || resolveProjectByCwd(config, beforeInfo?.cwd || '');
  const promptMountEnabled = isPromptAttachEnabled(turnProject);
  const beforeSessionKeys = promptMountEnabled
    ? await snapshotProjectTopLevelSessions({ hc, project: turnProject })
    : new Set();
  const buildTurnMountCards = async () => {
    if (!promptMountEnabled) return [];
    const newlySpawned = await findNewUnboundTopLevelSessions({
      hc,
      project: turnProject,
      config,
      knownKeys: beforeSessionKeys,
      excludeTargets: new Set([route.target, beforeInfo?.address].filter(Boolean)),
      markPrompted: true,
    }).catch(() => []);
    const spec = buildQuickMountCardSpec(newlySpawned, {
      roomName: turnProject?.roomName || ctx?.roomName || '',
    });
    return spec ? [spec] : [];
  };
  const beforeStatusMsg = beforeInfo.status?.msg || '';

  await watermarkStore
    ?.markLiveTurnStart(route.target, {
      pid: process.pid,
      turn: beforeInfo?.turn,
      statusMs: beforeInfo?.status_ms,
    })
    .catch(() => {});

  const workingCtx = (await feedback?.markWorking(ctx, rawText)) || ctx;

  const turnStartedMs = Date.now();
  await stateStore.write(route.target, {
    inFlight: {
      ctx: workingCtx,
      sentText: effectivePrompt,
      beforeText,
      beforeStatusMsg,
      startedAt: turnStartedMs,
    },
    queue: remainingQueue,
  });

  let interruptedByWatcher = false;
  const watcher = feedback?.startActiveQueueWatcher(workingCtx, {
    onInterrupt: async () => {
      interruptedByWatcher = true;
      await hc.interrupt(route.target).catch(() => {});
    },
  });

  const cachedWm = await watermarkStore?.read(route.target).catch(() => null);
  const knownTranscriptPath = getKnownTranscriptPath(cachedWm, beforeInfo);

  const effectiveForceSend =
    forceSend || (beforeInfo?.status?.state === 'blocked' && isPassiveBlockedStatus(beforeInfo, beforeText));

  let outcome;
  try {
    outcome = await waitUntilIdleOrBlocked({
      target: route.target,
      config,
      hc,
      signal,
      firstSendText: effectivePrompt,
      beforeText,
      beforeStatusMsg,
      deadlineMs,
      turnStartedMs,
      knownTranscriptPath,
      forceSend: effectiveForceSend,
      beforeTurn: typeof beforeInfo?.turn === 'number' ? beforeInfo.turn : null,
      beforeStatusMs: beforeInfo?.status_ms ?? null,
    });
  } finally {
    watcher?.stop();
  }

  if (outcome.cancelled) {
    // Prompt was already sent to hc before preemption; consume handoff so the queued follow-up won't re-inject it
    await consumePendingHandoff();
    // Do NOT interrupt hc or clear inFlight — the preempting next turn will wait for it & recover it!
    return { cancelled: true };
  }

  if (interruptedByWatcher) {
    await consumePendingHandoff();
    await watermarkStore?.clearLiveLease(route.target).catch(() => {});
    await feedback?.markDone(workingCtx);
    return {
      cancelled: false,
      text: `已按你的中途指令中断 \`${route.target}\` 本轮执行，正在切到下一条消息。`,
    };
  }

  if (outcome.statusState === 'blocked') {
    const blockedInfo = outcome.latestInfo || beforeInfo;
    const blockedKey = Number(blockedInfo?.status_ms) || 1;
    await watermarkStore?.clearLiveLease(route.target).catch(() => {});
    await watermarkStore?.write(route.target, { lastBlockedStatusMs: blockedKey }).catch(() => {});
    const blockedSnap = await hc.read(route.target, 35).catch(() => ({ text: '' }));
    const payload = buildBlockedDialogPayload({
      target: route.target,
      info: blockedInfo,
      screenText: blockedSnap?.text || '',
      hadIncomingMessage: false,
    });
    return {
      cancelled: false,
      blockedText: payload.text,
      blockedCard: payload.cardSpec,
    };
  }

  // Case 1: Chief finished writing its reply while background subagents/tasks stay running!
  if (outcome.earlySettled && outcome.settledReply) {
    await consumePendingHandoff();
    const watchTicket = {
      hcBin: config.hcBin,
      target: route.target,
      roomId: ctx?.roomId || '',
      threadRootId: ctx?.threadRootId || '',
      beforeText,
      beforeStatusMsg,
      sentText: effectivePrompt,
      sentAtMs: turnStartedMs,
      lastDeliveredText: outcome.settledReply,
      expectedTurn: beforeInfo?.turn,
      readHistoryLines: config.readHistoryLines || 200,
      reason: 'background_subagent',
      createdAt: new Date().toISOString(),
    };
    await watchStore?.write(route.target, watchTicket);
    const earlyInfo = outcome.latestInfo || beforeInfo;
    const earlyTranscript = outcome.transcriptPath || knownTranscriptPath;
    await watermarkStore
      ?.markDelivered(route.target, {
        turn: earlyInfo?.turn,
        statusMs: earlyInfo?.status_ms,
        deliveredReply: outcome.settledReply,
        transcriptPath: earlyTranscript,
        transcriptCreatedMs:
          typeof (earlyInfo?.created_ms ?? beforeInfo?.created_ms) === 'number'
            ? (earlyInfo?.created_ms ?? beforeInfo?.created_ms)
            : null,
        resumeMeta: captureResumeMeta({
          info: earlyInfo,
          transcriptPath: earlyTranscript,
          project: turnProject,
          existingMeta: cachedWm?.resumeMeta,
        }),
      })
      .catch(() => {});
    if (typeof spawnWatcher === 'function') {
      await spawnWatcher(watchTicket).catch(() => {});
    }
    await feedback?.markDone(workingCtx);
    const extraCards = await buildTurnMountCards();
    return {
      cancelled: false,
      text: outcome.settledReply,
      ...(extraCards.length > 0 ? { extraCards } : {}),
    };
  }

  // Case 2: Foreground work genuinely exceeded the full synchronous ACP window
  if (outcome.statusState === 'working') {
    await consumePendingHandoff();
    await watermarkStore?.clearLiveLease(route.target).catch(() => {});
    const watchTicket = {
      hcBin: config.hcBin,
      target: route.target,
      roomId: ctx?.roomId || '',
      threadRootId: ctx?.threadRootId || '',
      beforeText,
      beforeStatusMsg,
      sentText: effectivePrompt,
      sentAtMs: turnStartedMs,
      lastDeliveredText: '',
      expectedTurn: beforeInfo?.turn,
      readHistoryLines: config.readHistoryLines || 200,
      reason: 'timeout',
      createdAt: new Date().toISOString(),
    };
    await watchStore?.write(route.target, watchTicket);
    if (typeof spawnWatcher === 'function') {
      await spawnWatcher(watchTicket).catch(() => {});
    }
    return {
      cancelled: false,
      text: config.tagReplies
        ? '仍在后台处理中，有进展或完成后会自动发回本线程。'
        : `\`${route.target}\` 仍在后台处理中，有进展或完成后会自动发回本线程。`,
    };
  }

  await consumePendingHandoff();

  const afterSnap = await hc.read(route.target, config.readHistoryLines);
  const finalInfo = outcome.latestInfo || beforeInfo;
  const nativeRes = await readNativeTurnReplyWithMeta(finalInfo, {
    sentText: effectivePrompt,
    minTimestampMs: turnStartedMs - 5000,
    knownTranscriptPath,
  }).catch(() => ({ reply: '', transcriptPath: null }));
  const reply =
    nativeRes.reply ||
    extractNewReply({
      beforeText,
      afterText: afterSnap.text || '',
      sentText: effectivePrompt,
      beforeStatusMsg,
      afterStatusMsg: outcome.passiveBlocked ? '' : (outcome.latestInfo?.status?.msg || ''),
    });

  const finalTranscript = nativeRes.transcriptPath || knownTranscriptPath;
  const isErrorTurn = outcome.statusState === 'error' || finalInfo?.status?.state === 'error';

  // If a peer `<hc from>` or async turn ALREADY completed right after `effectivePrompt` before
  // `forwardToChief` read the transcript, hand that trailing turn off to `herdr-watchd` instead of
  // stamping the EOF watermark over it.
  let queuedTrailingTurn = false;
  if (!isErrorTurn && effectivePrompt && reply && finalTranscript) {
    const trailingRes = await readNativeTurnReplyWithMeta(finalInfo, {
      minTimestampMs: turnStartedMs - 5000,
      requireSettled: false,
      knownTranscriptPath: finalTranscript,
    }).catch(() => ({ reply: '', latestTimestampMs: 0 }));
    const trailingReply = String(trailingRes.reply || '').trim();
    const isNewerTrailing =
      !nativeRes.latestTimestampMs ||
      !trailingRes.latestTimestampMs ||
      trailingRes.latestTimestampMs >= nativeRes.latestTimestampMs;
    if (trailingReply && trailingReply !== String(reply).trim() && isNewerTrailing) {
      const watchTicket = {
        hcBin: config.hcBin,
        target: route.target,
        roomId: ctx?.roomId || '',
        threadRootId: ctx?.threadRootId || '',
        beforeText: afterSnap.text || '',
        beforeStatusMsg: outcome.latestInfo?.status?.msg || '',
        sentText: '',
        sentAtMs: Math.max(turnStartedMs, Number(nativeRes.latestTimestampMs) || 0),
        lastDeliveredText: reply,
        expectedTurn: outcome.latestInfo?.turn,
        readHistoryLines: config.readHistoryLines || 200,
        reason: 'trailing_turn',
        createdAt: new Date().toISOString(),
      };
      await watchStore?.write(route.target, watchTicket);
      if (typeof spawnWatcher === 'function') {
        await spawnWatcher(watchTicket).catch(() => {});
      }
      queuedTrailingTurn = true;
    }
  }

  await watermarkStore
    ?.markDelivered(route.target, {
      turn: queuedTrailingTurn ? beforeInfo?.turn : outcome.latestInfo?.turn,
      statusMs: queuedTrailingTurn ? beforeInfo?.status_ms : outcome.latestInfo?.status_ms,
      screenText: afterSnap.text || '',
      deliveredReply: reply,
      transcriptPath: finalTranscript,
      transcriptCreatedMs: typeof finalInfo?.created_ms === 'number' ? finalInfo.created_ms : null,
      resumeMeta: captureResumeMeta({
        info: finalInfo,
        transcriptPath: finalTranscript,
        project: turnProject,
        existingMeta: cachedWm?.resumeMeta,
      }),
    })
    .catch(() => {});

  if (isErrorTurn) {
    await feedback?.clearWorking(workingCtx);
  } else {
    await feedback?.markDone(workingCtx);
  }
  const extraCards = await buildTurnMountCards();

  let outText =
    reply ||
    (isErrorTurn
      ? `\`${route.target}\` 本轮执行报错（${finalInfo?.status?.msg || 'error'}），可发 \`!screen\` 查看完整终端输出。`
      : `\`${route.target}\` 已完成处理（turn ${outcome.latestInfo?.turn ?? '?'}），可发 \`!screen\` 查看完整终端输出。`);
  const media400Hit =
    isErrorTurn &&
    !nativeRes.reply &&
    isMedia400ErrorText(`${outText}\n${finalInfo?.status?.msg || ''}`);
  if (media400Hit) {
    outText += '\n\n（会话上下文可能混入了损坏或异常的媒体文件，可回滚清理该轮次或发 `!switch` 切新会话恢复。）';
  }
  const liveMediaObs = recordMedia400Observation(cachedWm?.media400State, {
    isError: isErrorTurn,
    isMedia400: media400Hit,
    statusMs: finalInfo?.status_ms,
    turn: finalInfo?.turn,
    errorSnippet: finalInfo?.status?.msg || outText,
  });
  if (liveMediaObs.changed && typeof watermarkStore?.write === 'function') {
    await watermarkStore.write(route.target, { media400State: liveMediaObs.nextState }).catch(() => {});
  }
  if (liveMediaObs.shouldAlert) {
    const rewindPayload = buildMediaRewindCardPayload({
      target: route.target,
      info: finalInfo,
      consecutiveCount: liveMediaObs.nextState.consecutiveCount,
      errorSnippet: liveMediaObs.nextState.lastErrorSnippet,
    });
    extraCards.push(rewindPayload.cardSpec);
  }

  return {
    cancelled: false,
    text: outText,
    ...(extraCards.length > 0 ? { extraCards } : {}),
  };
}
