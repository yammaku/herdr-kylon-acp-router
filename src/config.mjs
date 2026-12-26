import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG_PATH = resolve(__dirname, '../config/routes.json');

export async function loadConfig(configPath = process.env.HERDR_ACP_CONFIG || DEFAULT_CONFIG_PATH) {
  const raw = await readFile(configPath, 'utf8');
  const parsed = JSON.parse(raw);
  return {
    configPath,
    hcBin: process.env.HERDR_HC_BIN || parsed.hcBin || 'hc',
    kylonBin: process.env.KYLON_BIN || parsed.kylonBin || 'kylon',
    herdrAppBin: parsed.herdrAppBin === false ? false : (process.env.HERDR_APP_BIN || parsed.herdrAppBin || undefined),
    defaultMode: parsed.defaultMode || 'reply',
    waitChunkSeconds: Number(parsed.waitChunkSeconds) > 0 ? Number(parsed.waitChunkSeconds) : 90,
    maxWaitRounds: Number(parsed.maxWaitRounds) > 0 ? Number(parsed.maxWaitRounds) : 6,
    earlyReplyCheckSeconds: Number(parsed.earlyReplyCheckSeconds) > 0 ? Number(parsed.earlyReplyCheckSeconds) : 0,
    readHistoryLines: Number(parsed.readHistoryLines) > 0 ? Number(parsed.readHistoryLines) : 200,
    statusReactions: parsed.statusReactions !== false,
    queuePollIntervalMs: Number(parsed.queuePollIntervalMs) > 0 ? Number(parsed.queuePollIntervalMs) : 2500,
    icons: parsed.icons || undefined,
    stripMentions: Array.isArray(parsed.stripMentions) ? parsed.stripMentions : [],
    allowedUserIds: Array.isArray(parsed.allowedUserIds) ? parsed.allowedUserIds : [],
    tagReplies: Boolean(parsed.tagReplies),
    spawnPresets: parsed.spawnPresets && typeof parsed.spawnPresets === 'object' ? parsed.spawnPresets : {},
    projects: Array.isArray(parsed.projects) ? parsed.projects : [],
    routes: Array.isArray(parsed.routes) ? parsed.routes : [],
    fallbackTarget: process.env.HERDR_DEFAULT_TARGET || parsed.fallbackTarget || null,
  };
}

function matchesRoom(match, { roomId, roomName }) {
  if (!match) return false;
  if (match.roomId && roomId && match.roomId === roomId) return true;
  if (match.roomName && roomName && match.roomName === roomName) return true;
  return false;
}

export function resolveProject(config, context = {}) {
  const { roomId, roomName } = context;
  if (!roomId && !roomName) return null;
  return (
    (config.projects || []).find(
      (p) => (p.roomId && roomId && p.roomId === roomId) || (p.roomName && roomName && p.roomName === roomName)
    ) || null
  );
}

export function resolveProjectByCwd(config, cwd) {
  if (!cwd) return null;
  const cleanCwd = String(cwd).replace(/\/+$/, '');
  const candidates = (config.projects || [])
    .filter((p) => p.repoPath)
    .map((p) => ({ project: p, cleanRepo: String(p.repoPath).replace(/\/+$/, '') }))
    .filter(({ cleanRepo }) => cleanCwd === cleanRepo || cleanCwd.startsWith(`${cleanRepo}/`))
    .sort((a, b) => b.cleanRepo.length - a.cleanRepo.length);
  return candidates[0]?.project || null;
}

export function listRoomThreadRoutes(config, { roomId, roomName } = {}) {
  return (config.routes || []).filter(
    (r) => Boolean(r.match?.threadRootId) && matchesRoom(r.match, { roomId, roomName })
  );
}

export function findRouteForTarget(config, { roomId, roomName, target } = {}) {
  if (!target) return null;
  const matches = (config.routes || []).filter(
    (r) => r.target === target && (!roomId && !roomName ? true : matchesRoom(r.match, { roomId, roomName }))
  );
  // Prefer active (non-handed-over) thread route first, then any thread route, then room route
  const activeThread = matches.find((r) => r.match?.threadRootId && !r.handedOverTo);
  if (activeThread) return normalizeRoute(activeThread, config);
  const anyThread = matches.find((r) => r.match?.threadRootId);
  if (anyThread) return normalizeRoute(anyThread, config);
  const activeAny = matches.find((r) => !r.handedOverTo);
  if (activeAny) return normalizeRoute(activeAny, config);
  return matches[0] ? normalizeRoute(matches[0], config) : null;
}

/**
 * Resolve the most specific matching route for a parsed Kylon context.
 * Priority:
 *  1. Exact roomId + threadRootId
 *  2. Exact roomId (without threadRootId constraint — omitted for Project Lobby rooms)
 *  3. Wildcard route (match.any === true)
 *  4. fallbackTarget
 */
export function resolveRoute(config, context = {}) {
  const { roomId, roomName, threadRootId } = context;

  if ((roomId || roomName) && threadRootId) {
    const exactThread = config.routes.find(
      (r) => matchesRoom(r.match, { roomId, roomName }) && r.match?.threadRootId === threadRootId
    );
    if (exactThread) return normalizeRoute(exactThread, config);
  }

  if (roomId || roomName) {
    const roomOnly = config.routes.find(
      (r) => matchesRoom(r.match, { roomId, roomName }) && !r.match?.threadRootId
    );
    if (roomOnly) return normalizeRoute(roomOnly, config);
  }

  const wildcard = config.routes.find((r) => r.match?.any === true);
  if (wildcard) return normalizeRoute(wildcard, config);

  if (config.fallbackTarget) {
    return {
      id: 'fallback',
      target: config.fallbackTarget,
      mode: config.defaultMode,
      allowNonHuman: false,
      description: 'Default fallback target',
    };
  }

  return null;
}

function normalizeRoute(route, config) {
  return {
    id: route.id || route.target,
    match: route.match || {},
    target: route.target,
    title: route.title || route.target,
    mode: route.mode || config.defaultMode || 'reply',
    allowNonHuman: Boolean(route.allowNonHuman),
    allowedUserIds: Array.isArray(route.allowedUserIds) ? route.allowedUserIds : config.allowedUserIds,
    description: route.description || '',
    handedOverFrom: route.handedOverFrom || null,
    handedOverTo: route.handedOverTo || null,
    providerSessions:
      route.providerSessions && typeof route.providerSessions === 'object' ? route.providerSessions : {},
    pendingHandoff:
      route.pendingHandoff && typeof route.pendingHandoff === 'object' ? route.pendingHandoff : null,
    createdAt: route.createdAt || null,
    updatedAt: route.updatedAt || null,
  };
}

/**
 * Atomically bind a Thread (or Room when threadRootId is omitted) to a live hc session in routes.json.
 */
export async function upsertRoute(
  configPath,
  { roomId, roomName, threadRootId, target, title, handedOverFrom, description }
) {
  if (!roomId) throw new Error('Missing roomId for route binding');
  const raw = await readFile(configPath, 'utf8');
  const parsed = JSON.parse(raw);
  const routes = Array.isArray(parsed.routes) ? [...parsed.routes] : [];

  const isThread = Boolean(threadRootId);
  const existingIdx = routes.findIndex((r) =>
    isThread
      ? r.match?.roomId === roomId && r.match?.threadRootId === threadRootId
      : r.match?.roomId === roomId && !r.match?.threadRootId
  );

  const match = isThread
    ? roomName
      ? { roomId, roomName, threadRootId }
      : { roomId, threadRootId }
    : roomName
      ? { roomId, roomName }
      : { roomId };

  const now = new Date().toISOString();
  const prev = existingIdx >= 0 ? routes[existingIdx] : null;
  const entry = {
    ...(prev || {}),
    id:
      prev?.id ||
      (isThread ? `${roomName || roomId}-${target}-${threadRootId.slice(0, 6)}` : `${roomName || roomId}-default`),
    match,
    target,
    title: title || prev?.title || target,
    mode: prev?.mode || parsed.defaultMode || 'reply',
    description: description || prev?.description || (isThread ? `Session thread for ${target}` : `${roomName || roomId} default Chief`),
    createdAt: prev?.createdAt || now,
    updatedAt: now,
  };

  if (handedOverFrom) {
    entry.handedOverFrom = handedOverFrom;
  }
  // Re-binding a thread to a live target clears any stale handover marker
  delete entry.handedOverTo;

  if (existingIdx >= 0) {
    routes[existingIdx] = entry;
  } else if (isThread) {
    routes.unshift(entry);
  } else {
    routes.push(entry);
  }

  parsed.routes = routes;
  await writeFile(configPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  return entry;
}

/**
 * Mark an old session's active Thread route as handed over to a successor Thread.
 * Returns the updated old route (or null if none existed).
 */
export async function markRouteHandedOver(
  configPath,
  { roomId, fromTarget, toTarget, toThreadRootId, toTitle }
) {
  if (!roomId || !fromTarget || !toTarget || !toThreadRootId) return null;
  const raw = await readFile(configPath, 'utf8');
  const parsed = JSON.parse(raw);
  const routes = Array.isArray(parsed.routes) ? [...parsed.routes] : [];

  const idx = routes.findIndex(
    (r) =>
      r.match?.roomId === roomId &&
      Boolean(r.match?.threadRootId) &&
      r.target === fromTarget &&
      r.match.threadRootId !== toThreadRootId &&
      !r.handedOverTo
  );
  if (idx < 0) return null;

  const now = new Date().toISOString();
  routes[idx] = {
    ...routes[idx],
    handedOverTo: {
      target: toTarget,
      threadRootId: toThreadRootId,
      title: toTitle || toTarget,
      at: now,
    },
    updatedAt: now,
  };

  parsed.routes = routes;
  await writeFile(configPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  return routes[idx];
}

/**
 * Remove a thread-specific route entry.
 */
export async function removeThreadRoute(configPath, { roomId, threadRootId }) {
  if (!roomId || !threadRootId) return false;
  const raw = await readFile(configPath, 'utf8');
  const parsed = JSON.parse(raw);
  const routes = Array.isArray(parsed.routes) ? parsed.routes : [];
  const next = routes.filter((r) => !(r.match?.roomId === roomId && r.match?.threadRootId === threadRootId));
  if (next.length === routes.length) return false;
  parsed.routes = next;
  await writeFile(configPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  return true;
}

/**
 * Atomically switch the active target of an existing route in-place, updating parked
 * `providerSessions` and arming `pendingHandoff` for lazy injection on the next turn.
 */
export async function updateRouteSwitchState(
  configPath,
  { roomId, threadRootId = null, target, providerSessions = null, pendingHandoff = undefined }
) {
  if (!roomId || !target) throw new Error('Missing roomId or target for route switch');
  const raw = await readFile(configPath, 'utf8');
  const parsed = JSON.parse(raw);
  const routes = Array.isArray(parsed.routes) ? [...parsed.routes] : [];

  const isThread = Boolean(threadRootId);
  const idx = routes.findIndex((r) =>
    isThread
      ? r.match?.roomId === roomId && r.match?.threadRootId === threadRootId
      : r.match?.roomId === roomId && !r.match?.threadRootId
  );
  if (idx < 0) return null;

  const prev = routes[idx];
  const next = {
    ...prev,
    target,
    providerSessions:
      providerSessions && typeof providerSessions === 'object'
        ? providerSessions
        : prev.providerSessions || {},
    updatedAt: new Date().toISOString(),
  };

  if (pendingHandoff === null) {
    delete next.pendingHandoff;
  } else if (pendingHandoff !== undefined) {
    next.pendingHandoff = pendingHandoff;
  }

  routes[idx] = next;
  parsed.routes = routes;
  await writeFile(configPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  return next;
}

/**
 * Clear an armed `pendingHandoff` once the target session has consumed it cleanly.
 */
export async function clearRoutePendingHandoff(
  configPath,
  { roomId, threadRootId = null, expectedTarget = '' }
) {
  if (!roomId) return false;
  const raw = await readFile(configPath, 'utf8');
  const parsed = JSON.parse(raw);
  const routes = Array.isArray(parsed.routes) ? [...parsed.routes] : [];

  const isThread = Boolean(threadRootId);
  const idx = routes.findIndex((r) =>
    isThread
      ? r.match?.roomId === roomId && r.match?.threadRootId === threadRootId
      : r.match?.roomId === roomId && !r.match?.threadRootId
  );
  if (idx < 0) return false;
  const prev = routes[idx];
  if (!prev.pendingHandoff) return false;
  if (expectedTarget && prev.pendingHandoff.toTarget && prev.pendingHandoff.toTarget !== expectedTarget) {
    return false;
  }

  const next = { ...prev, updatedAt: new Date().toISOString() };
  delete next.pendingHandoff;
  routes[idx] = next;
  parsed.routes = routes;
  await writeFile(configPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  return true;
}
