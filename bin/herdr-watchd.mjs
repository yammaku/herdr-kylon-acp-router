#!/usr/bin/env node
import { appendFileSync, mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHcClient } from '../src/hc-client.mjs';
import { createWatchStore } from '../src/watch-store.mjs';
import {
  createWatermarkStore,
  getKnownTranscriptPath,
  hashText,
  isProcessAlive,
} from '../src/watermark-store.mjs';
import { loadConfig, resolveProjectByCwd, findRouteForTarget } from '../src/config.mjs';
import {
  extractNewReply,
  extractLatestTurnReply,
  extractDeltaAfterDelivered,
  hasActiveForegroundSpinner,
  isForegroundPromptIdle,
} from '../src/reply-extractor.mjs';
import { readNativeTurnReplyWithMeta, readNativeTurnsSinceWatermark } from '../src/native-transcript.mjs';
import { isBareShellSession, captureResumeMeta } from '../src/session-recovery.mjs';
import {
  isPromptAttachEnabled,
  findNewUnboundTopLevelSessions,
  buildQuickMountCardSpec,
} from '../src/router.mjs';
import { extractRichUiDirectives } from '../src/ui-cards.mjs';
import { extractAttachmentDirectives } from '../src/attachments.mjs';
import { inspectLocalFileLinks, downgradeLocalFileLinks } from '../src/local-file-links.mjs';
import { createAsyncDeliveryStore } from '../src/async-delivery.mjs';
import { buildBlockedDialogPayload, isPassiveBlockedStatus } from '../src/blocked-dialog.mjs';
import {
  isMedia400ErrorText,
  recordMedia400Observation,
  buildMediaRewindCardPayload,
} from '../src/media-400-recovery.mjs';
import { runChiefNotify, resolveWebhookEntry, DEFAULT_WEBHOOKS_PATH } from './chief-notify.mjs';
import { runChiefThread } from './chief-thread.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_FILE = resolve(__dirname, '../logs/watchd.log');
const MAX_TICKET_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_LIVE_LEASE_MS = 15 * 60 * 1000; // 15 minutes
const POLL_INTERVAL_MS = 4000;
const CHILD_BLOCKED_DEBOUNCE_MS = Number(process.env.HERDR_CHILD_BLOCKED_DEBOUNCE_MS) || 20000;
const AUTO_ATTACH_GRACE_MS = 10000; // Wait 10s so explicit `chief-thread open --from ...` wins first

async function statTranscriptFile(transcriptPath) {
  if (!transcriptPath) return null;
  try {
    const st = await stat(transcriptPath);
    if (st.isFile()) {
      return { mtimeMs: st.mtimeMs, size: st.size };
    }
  } catch {
    // Missing or unreadable transcript file
  }
  return null;
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, line, 'utf8');
  } catch {
    // Ignore log write failure
  }
}

const PLAIN_NOTIFY_CHUNK_CHARS = 3400;
const MAX_PLAIN_CHUNKS_PER_TICK = 3;
const MAX_CONSECUTIVE_DELIVERY_ERRORS = 5;

function parseRetryAfterMs(errMessage, fallbackMs = 15000) {
  const raw = String(errMessage || '');
  const m = raw.match(/"retryAfterMs"\s*:\s*(\d+)/i);
  if (m) return Math.min(Math.max(Number(m[1]) + 2000, 5000), 5 * 60 * 1000);
  if (/\b429\b|rate limit/i.test(raw)) return 65000;
  return fallbackMs;
}

/**
 * Split long async replies cleanly at paragraph / line boundaries so no characters
 * are ever silently truncated by downstream webhook body limits.
 */
export function splitNotifyChunks(text, maxChars = PLAIN_NOTIFY_CHUNK_CHARS) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const chunks = [];
  let remaining = clean;
  while (remaining.length > maxChars) {
    const windowStr = remaining.slice(0, maxChars);
    let cut = windowStr.lastIndexOf('\n\n');
    if (cut < Math.floor(maxChars * 0.45)) {
      cut = windowStr.lastIndexOf('\n');
    }
    if (cut < Math.floor(maxChars * 0.45)) {
      cut = maxChars;
    }
    const piece = remaining.slice(0, cut).trimEnd();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function formatNotifyBody(rawDelta, { target, turn, isFinal }) {
  const { cleanedText: afterAttach, paths } = extractAttachmentDirectives(rawDelta || '');
  const { cleanedText: bodyText, cardSpecs, cardFilePaths, htmlItems } = extractRichUiDirectives(afterAttach);
  const fileLinkInfo = inspectLocalFileLinks(bodyText);
  const hasCard = cardSpecs.length > 0 || cardFilePaths.length > 0;
  const attachmentCount = paths.length + htmlItems.length;
  const hasUploadableFileLinks = fileLinkInfo.uploadableCount > 0;
  const hasRichPayload = hasCard || attachmentCount > 0 || hasUploadableFileLinks;
  const hints = [];
  if (hasCard) {
    hints.push('本轮末尾包含选择卡片，发 `!last` 可立即渲染为原生点选卡片');
  }
  if (attachmentCount > 0) {
    hints.push(`含 ${attachmentCount} 份本地附件/HTML 预览，发 \`!last\` 可直接上传展示`);
  }
  const suffix = hints.length > 0 ? `\n\n（${hints.join('；')}。）` : '';
  const core =
    bodyText ||
    (isFinal ? `\`${target}\` 后台任务已完成（turn ${turn ?? '?'}）${hasRichPayload ? '' : '，发 `!last` 查看完整输出'}。` : '');
  const plainSafeBody = fileLinkInfo.totalCount > 0 ? downgradeLocalFileLinks(bodyText) : bodyText;
  const fallbackCore =
    plainSafeBody ||
    (isFinal ? `\`${target}\` 后台任务已完成（turn ${turn ?? '?'}），发 \`!last\` 查看完整输出。` : '');
  return {
    coreText: core,
    text: fallbackCore ? `${fallbackCore}${suffix}` : '',
    hasCard,
    attachmentCount,
    hasUploadableFileLinks,
    hasRichPayload,
    paths,
    htmlItems,
    cardSpecs,
    cardFilePaths,
  };
}

/**
 * Stage a local rich-delivery manifest (attachments + HTML + KYLON_CARD) and trigger
 * the silent external-agent Coding Chief webhook (`richUrl`) so files and native cards
 * land straight in the session Thread with zero LLM tokens and no `!last` required.
 */
export async function triggerRichAsyncDelivery({
  target,
  roomId = '',
  threadRootId = '',
  title = '',
  text = '',
  urgent = false,
  attachmentPaths = [],
  htmlItems = [],
  cardSpecs = [],
  cardFilePaths = [],
  webhooksPath = process.env.HERDR_WEBHOOKS_CONFIG || DEFAULT_WEBHOOKS_PATH,
  routesPath = process.env.HERDR_ACP_CONFIG,
  asyncDeliveryStore = createAsyncDeliveryStore(),
  fetchImpl = fetch,
  logger = log,
} = {}) {
  let resolved;
  try {
    resolved = await resolveWebhookEntry(target || roomId, { webhooksPath, routesPath });
  } catch (err) {
    return { delivered: false, reason: err.message };
  }
  const richUrl = resolved?.entry?.richUrl;
  if (!richUrl) {
    return { delivered: false, reason: 'no_rich_url' };
  }

  const finalRoomId = roomId || resolved.entry.roomId || '';
  const finalThreadRootId = threadRootId || resolved.inferredThreadRootId || '';

  const { eventId, nonce } = await asyncDeliveryStore.stage({
    target,
    roomId: finalRoomId,
    threadRootId: finalThreadRootId,
    title,
    text,
    urgent,
    attachmentPaths,
    htmlItems,
    cardSpecs,
    cardFilePaths,
  });

  try {
    const resp = await fetchImpl(richUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': eventId,
      },
      body: JSON.stringify({
        kind: 'herdr_async_deliver',
        eventId,
        nonce,
        target,
        threadRootId: finalThreadRootId,
      }),
    });
    const respText = await resp.text().catch(() => '');
    if (!resp.ok) {
      logger(`rich async webhook failed (${resp.status}) target=${target} eventId=${eventId}: ${respText.slice(0, 180)}`);
      return { delivered: false, reason: `http_${resp.status}` };
    }
    return { delivered: true, eventId };
  } catch (err) {
    logger(`rich async webhook error target=${target} eventId=${eventId}: ${err.message}`);
    return { delivered: false, reason: err.message };
  }
}

async function deliverUpdate({
  formatted,
  target,
  roomId = '',
  threadRootId = '',
  title,
  urgent = false,
  notifyRunner,
  richDeliverer,
  startChunkIndex = 0,
  nowMs = Date.now(),
  logger = log,
}) {
  // Route rich payloads AND long (>1 chunk) messages through `richUrl` first so even a 20k-char
  // reply uses ONE single webhook POST instead of bursting past Kylon's 5/min webhook rate limit.
  if (
    startChunkIndex === 0 &&
    (formatted.hasRichPayload || formatted.text.length > PLAIN_NOTIFY_CHUNK_CHARS) &&
    typeof richDeliverer === 'function'
  ) {
    const richRes = await richDeliverer({
      target,
      roomId,
      threadRootId,
      title,
      text: formatted.coreText,
      urgent,
      attachmentPaths: formatted.paths,
      htmlItems: formatted.htmlItems,
      cardSpecs: formatted.cardSpecs,
      cardFilePaths: formatted.cardFilePaths,
      logger,
    });
    if (richRes?.delivered) {
      return { mode: 'rich', eventId: richRes.eventId, partial: false };
    }
  }

  const chunks = splitNotifyChunks(formatted.text, PLAIN_NOTIFY_CHUNK_CHARS);
  if (chunks.length === 0) {
    return { mode: 'plain', chunks: 0, sentCount: 0, totalChunks: 0, partial: false };
  }

  let sentCount = Math.min(Math.max(0, Number(startChunkIndex) || 0), chunks.length);
  const batchEnd = Math.min(chunks.length, sentCount + MAX_PLAIN_CHUNKS_PER_TICK);

  for (let i = sentCount; i < batchEnd; i++) {
    const chunkTitle = chunks.length > 1 ? `${title}（${i + 1}/${chunks.length}）` : title;
    const args = [target, chunks[i], '--title', chunkTitle, '--internal-watchd'];
    if (urgent && i === 0) args.push('--urgent');
    if (threadRootId) args.push('--thread', threadRootId);
    try {
      await notifyRunner(args);
      sentCount = i + 1;
    } catch (err) {
      const retryMs = parseRetryAfterMs(err.message);
      return {
        mode: 'plain',
        chunks: chunks.length,
        sentCount,
        totalChunks: chunks.length,
        partial: true,
        error: err.message,
        nextAttemptAfterMs: nowMs + retryMs,
      };
    }
  }

  if (sentCount < chunks.length) {
    // Pause 65s before sending the next plain-webhook batch so we stay cleanly under 5 req/min
    return {
      mode: 'plain',
      chunks: chunks.length,
      sentCount,
      totalChunks: chunks.length,
      partial: true,
      nextAttemptAfterMs: nowMs + 65000,
    };
  }

  return { mode: 'plain', chunks: chunks.length, sentCount, totalChunks: chunks.length, partial: false };
}

/**
 * Process one explicit watch ticket tick (written on early-reply handoff or 540s timeout).
 */
async function attachNewSessionMountCardIfAny({
  formatted,
  hc,
  config,
  roomId,
  target,
  info,
  seenTerminalAddresses,
  logger = log,
}) {
  if (!formatted || !config || !seenTerminalAddresses) return;
  const project =
    (config.projects || []).find((p) => p?.roomId && p.roomId === roomId) ||
    resolveProjectByCwd(config, info?.cwd || '');
  if (!isPromptAttachEnabled(project)) return;

  const newlySpawned = await findNewUnboundTopLevelSessions({
    hc,
    project,
    config,
    knownKeys: seenTerminalAddresses,
    excludeTargets: new Set([target, info?.address].filter(Boolean)),
    markPrompted: true,
  }).catch(() => []);

  if (newlySpawned.length === 0) return;
  for (const s of newlySpawned) {
    if (s.address) seenTerminalAddresses.add(s.address);
    if (s.name) seenTerminalAddresses.add(s.name);
  }
  const spec = buildQuickMountCardSpec(newlySpawned, {
    roomName: project.roomName || '',
  });
  if (!spec) return;
  formatted.cardSpecs = [...(formatted.cardSpecs || []), spec];
  formatted.hasCard = true;
  formatted.hasRichPayload = true;
  logger(
    `attached 1-tap mount card for newly spawned top-level session(s): ${newlySpawned.map((s) => s.name).join(', ')}`
  );
}

export async function processWatchTicket(
  ticket,
  {
    watchStore,
    watermarkStore = null,
    stabilityMap,
    config = null,
    seenTerminalAddresses = null,
    hcClientFactory = createHcClient,
    notifyRunner = runChiefNotify,
    richDeliverer = notifyRunner === runChiefNotify ? triggerRichAsyncDelivery : null,
    logger = log,
    nowMs = Date.now(),
  }
) {
  if (!ticket?.target) return { action: 'skip' };

  if (Number(ticket.nextAttemptAfterMs) > nowMs) {
    return { action: 'backoff', retryAtMs: Number(ticket.nextAttemptAfterMs) };
  }

  const createdMs = ticket.createdAt ? Date.parse(ticket.createdAt) : nowMs;
  if (Number.isFinite(createdMs) && nowMs - createdMs > MAX_TICKET_AGE_MS) {
    await watchStore.clear(ticket.target);
    stabilityMap.delete(ticket.target);
    logger(`expired watch ticket target=${ticket.target}`);
    return { action: 'expired' };
  }

  const hc = hcClientFactory(ticket.hcBin || process.env.HERDR_HC_BIN || 'hc');
  let info;
  try {
    info = await hc.get(ticket.target);
  } catch (err) {
    await watchStore.clear(ticket.target);
    stabilityMap.delete(ticket.target);
    logger(`cleared watch ticket for missing target=${ticket.target}: ${err.message}`);
    return { action: 'missing' };
  }

  if (info.state !== 'live') {
    await watchStore.clear(ticket.target);
    stabilityMap.delete(ticket.target);
    logger(`cleared watch ticket for non-live target=${ticket.target} state=${info.state}`);
    return { action: 'not_live' };
  }

  const rawStatusState = info.status?.state || 'idle';
  const snap = await hc.read(ticket.target, Number(ticket.readHistoryLines) || 200);
  const screenText = snap?.text || '';
  const passiveBlocked = rawStatusState === 'blocked' && isPassiveBlockedStatus(info, screenText);
  const statusState = passiveBlocked ? 'done' : rawStatusState;

  // If the watched session hit an interactive confirmation/permission dialog, notify immediately
  // with a 1-tap approval card (once per dialog) and keep watching until it finishes!
  if (statusState === 'blocked') {
    stabilityMap.delete(ticket.target);
    const blockedKey = Number(info.status_ms) || 1;
    const wm = await watermarkStore?.read(ticket.target).catch(() => null);
    if (wm?.lastBlockedStatusMs !== blockedKey) {
      const payload = buildBlockedDialogPayload({ target: ticket.target, info, screenText, hadIncomingMessage: false });
      const formatted = {
        coreText: payload.text,
        text: `${payload.text}\n\n（也可直接回复 \`!keys enter\` 放行、\`!keys down enter\` 拒绝或 \`!keys esc\` 取消。）`,
        hasCard: true,
        attachmentCount: 0,
        hasRichPayload: true,
        paths: [],
        htmlItems: [],
        cardSpecs: [payload.cardSpec],
        cardFilePaths: [],
      };
      const delivery = await deliverUpdate({
        formatted,
        target: ticket.target,
        roomId: ticket.roomId || '',
        threadRootId: ticket.threadRootId || '',
        title: '等待终端确认弹窗',
        urgent: true,
        notifyRunner,
        richDeliverer,
        logger,
      });
      await watermarkStore?.write(ticket.target, { lastBlockedStatusMs: blockedKey }).catch(() => {});
      logger(`delivered blocked-dialog card target=${ticket.target} mode=${delivery.mode} thread=${ticket.threadRootId || 'inferred'}`);
      return { action: 'blocked_notified', mode: delivery.mode };
    }
    return { action: 'waiting_blocked' };
  }
  const ticketWm = await watermarkStore?.read(ticket.target).catch(() => null);
  const knownTranscriptPath = getKnownTranscriptPath(ticketWm, info);
  const ticketMinTs = Number(ticket.sentAtMs) > 0 ? Number(ticket.sentAtMs) - 5000 : 0;
  let nativeRes = await readNativeTurnReplyWithMeta(info, {
    sentText: ticket.sentText || '',
    minTimestampMs: ticketMinTs,
    requireSettled: statusState === 'working',
    knownTranscriptPath,
  }).catch(() => ({ reply: '', transcriptPath: null, settled: false, foundUserTurn: false, latestTimestampMs: 0 }));
  let usedPromptlessFallback = false;
  let supersededSentTurn = false;
  if (!nativeRes.reply && !nativeRes.foundUserTurn) {
    // Fallback when prompt wasn't recorded in the native transcript (e.g. swallowed by a transient
    // CLI survey, wrapped/normalized differently, or superseded by background-task / `<hc from>`
    // wakeups while still `working`). Keep `requireSettled: true` while working so mid-tool chatter
    // is never leaked, and deduplicate against already-delivered watermark text below.
    usedPromptlessFallback = true;
    nativeRes = await readNativeTurnReplyWithMeta(info, {
      minTimestampMs: statusState === 'working' ? ticketMinTs : 0,
      requireSettled: statusState === 'working',
      knownTranscriptPath: nativeRes.transcriptPath || knownTranscriptPath,
    }).catch(() => ({ reply: '', transcriptPath: nativeRes.transcriptPath || null, settled: false, foundUserTurn: false, latestTimestampMs: 0 }));
  } else if (
    ticket.sentText &&
    (Boolean(ticket.lastDeliveredText) || (nativeRes.foundUserTurn && nativeRes.settled)) &&
    !extractDeltaAfterDelivered(nativeRes.reply || '', ticket.lastDeliveredText || '')
  ) {
    // While a watch ticket stays open (e.g. a background timer or long-running command keeps
    // `status === 'working'`), a subsequent turn (`<hc from>`, `SYSTEM_MESSAGE` timer, or local
    // terminal input) can arrive AFTER `ticket.sentText`. Because `sentText`-anchored parsing stops
    // before the next `USER_INPUT`, probe the latest turn promptlessly so new settled replies and
    // `KYLON_CARD` prompts are never swallowed by a stale watch ticket.
    const latestRes = await readNativeTurnReplyWithMeta(info, {
      minTimestampMs: ticketMinTs,
      requireSettled: statusState === 'working',
      knownTranscriptPath: nativeRes.transcriptPath || knownTranscriptPath,
    }).catch(() => ({ reply: '', transcriptPath: nativeRes.transcriptPath || null, settled: false, foundUserTurn: false, latestTimestampMs: 0 }));
    const latestText = String(latestRes.reply || '').trim();
    const isNewerTimestamp =
      !nativeRes.latestTimestampMs ||
      !latestRes.latestTimestampMs ||
      latestRes.latestTimestampMs >= nativeRes.latestTimestampMs;
    const isDistinctFromDelivered =
      Boolean(latestText) &&
      latestText !== String(nativeRes.reply || '').trim() &&
      Boolean(extractDeltaAfterDelivered(latestText, ticket.lastDeliveredText || '')) &&
      hashText(latestText) !== ticketWm?.lastDeliveredReplyHash &&
      Boolean(extractDeltaAfterDelivered(latestText, ticketWm?.lastDeliveredReply || ''));
    if (isNewerTimestamp && isDistinctFromDelivered) {
      nativeRes = latestRes;
      supersededSentTurn = true;
    } else if (
      statusState === 'working' &&
      latestRes.transcriptPath &&
      latestRes.foundUserTurn &&
      !latestRes.settled
    ) {
      nativeRes = latestRes;
    }
  }
  let nativeReply = nativeRes.reply || '';
  let suppressedAlreadyDelivered = false;
  if (usedPromptlessFallback && nativeReply && !ticket.lastDeliveredText) {
    const prevWmReply = String(ticketWm?.lastDeliveredReply || '').trim();
    const trimmedNative = nativeReply.trim();
    if (prevWmReply && (prevWmReply === trimmedNative || prevWmReply.includes(trimmedNative))) {
      nativeReply = '';
      suppressedAlreadyDelivered = true;
    }
  }
  const nativeUnsettledWorking =
    statusState === 'working' &&
    Boolean(nativeRes.transcriptPath) &&
    Boolean(nativeRes.foundUserTurn) &&
    !nativeRes.settled;
  const fullReply =
    nativeReply ||
    (nativeUnsettledWorking || suppressedAlreadyDelivered
      ? ''
      : extractNewReply({
          beforeText: ticket.beforeText || '',
          afterText: screenText,
          sentText: ticket.sentText || '',
          beforeStatusMsg: statusState === 'working' ? '' : (ticket.beforeStatusMsg || ''),
          afterStatusMsg: statusState === 'working' || passiveBlocked ? '' : (info.status?.msg || ''),
        }));
  const resolvedTranscriptPath = nativeRes.transcriptPath || knownTranscriptPath;
  const delta = extractDeltaAfterDelivered(fullReply, ticket.lastDeliveredText || '');

  // Final completion: status is no longer working
  if (statusState !== 'working') {
    // Newly spawned `!new` initial-task sessions may briefly report idle before the CLI finishes booting
    if (!delta && Number(ticket.bootGraceUntilMs) > 0 && nowMs < Number(ticket.bootGraceUntilMs)) {
      return { action: 'booting' };
    }
    stabilityMap.delete(ticket.target);
    const fresh = await watchStore.read(ticket.target);
    if (!fresh || fresh.createdAt !== ticket.createdAt) {
      return { action: 'superseded' };
    }

    if (delta || !ticket.lastDeliveredText) {
      const formatted = formatNotifyBody(delta, { target: ticket.target, turn: info.turn, isFinal: true });
      await attachNewSessionMountCardIfAny({
        formatted,
        hc,
        config,
        roomId: ticket.roomId || '',
        target: ticket.target,
        info,
        seenTerminalAddresses,
        logger,
      });
      if (formatted.text || formatted.hasRichPayload) {
        const bodyHash = hashText(formatted.text || formatted.coreText);
        const startChunkIndex =
          fresh.pendingChunkDelivery?.hash === bodyHash ? Number(fresh.pendingChunkDelivery.sentCount) || 0 : 0;
        const delivery = await deliverUpdate({
          formatted,
          target: ticket.target,
          roomId: ticket.roomId || '',
          threadRootId: ticket.threadRootId || '',
          title: '后台执行已完成',
          urgent: true,
          notifyRunner,
          richDeliverer,
          startChunkIndex,
          nowMs,
          logger,
        });
        if (delivery.partial) {
          const nextErrors = delivery.error ? (Number(fresh.consecutiveErrors) || 0) + 1 : 0;
          if (nextErrors >= MAX_CONSECUTIVE_DELIVERY_ERRORS) {
            logger(
              `circuit-breaker cleared watch ticket target=${ticket.target} after ${nextErrors} errors (sent ${delivery.sentCount}/${delivery.totalChunks}): ${delivery.error}`
            );
            await watchStore.clear(ticket.target);
            return { action: 'circuit_broken', sentCount: delivery.sentCount, totalChunks: delivery.totalChunks };
          }
          await watchStore.write(ticket.target, {
            ...fresh,
            pendingChunkDelivery: {
              hash: bodyHash,
              sentCount: delivery.sentCount,
              totalChunks: delivery.totalChunks,
            },
            nextAttemptAfterMs: delivery.nextAttemptAfterMs || nowMs + 65000,
            consecutiveErrors: nextErrors,
          });
          logger(
            `partial final delivery target=${ticket.target} sent=${delivery.sentCount}/${delivery.totalChunks} nextRetryInMs=${(delivery.nextAttemptAfterMs || nowMs + 65000) - nowMs}${delivery.error ? ` err=${delivery.error}` : ''}`
          );
          return {
            action: 'partial_delivered',
            sentCount: delivery.sentCount,
            totalChunks: delivery.totalChunks,
            nextAttemptAfterMs: delivery.nextAttemptAfterMs,
          };
        }
        logger(
          `delivered final background update target=${ticket.target} mode=${delivery.mode} thread=${ticket.threadRootId || 'inferred'} hasCard=${formatted.hasCard} attachments=${formatted.attachmentCount} chars=${formatted.coreText.length}`
        );
      }
    }
    // If a subsequent peer/async turn ALREADY completed right after `ticket.sentText` before this
    // final poll ran, keep the watch ticket open (advancing past `sentText`) so the next tick
    // delivers that trailing turn cleanly instead of burying it behind the EOF watermark.
    if (ticket.sentText && !supersededSentTurn && fullReply && resolvedTranscriptPath) {
      const trailingRes = await readNativeTurnReplyWithMeta(info, {
        minTimestampMs: ticketMinTs,
        requireSettled: false,
        knownTranscriptPath: resolvedTranscriptPath,
      }).catch(() => ({ reply: '', transcriptPath: null, settled: false, foundUserTurn: false, latestTimestampMs: 0 }));
      const trailingReply = String(trailingRes.reply || '').trim();
      const isNewerTrailing =
        !nativeRes.latestTimestampMs ||
        !trailingRes.latestTimestampMs ||
        trailingRes.latestTimestampMs >= nativeRes.latestTimestampMs;
      const hasDistinctTrailing =
        Boolean(trailingReply) &&
        trailingReply !== String(fullReply).trim() &&
        Boolean(extractDeltaAfterDelivered(trailingReply, fullReply)) &&
        hashText(trailingReply) !== ticketWm?.lastDeliveredReplyHash &&
        isNewerTrailing;
      if (hasDistinctTrailing) {
        const nextSentAtMs = Math.max(Number(fresh.sentAtMs) || 0, Number(nativeRes.latestTimestampMs) || 0);
        await watchStore.write(ticket.target, {
          ...fresh,
          sentText: '',
          sentAtMs: nextSentAtMs,
          lastDeliveredText: fullReply,
          pendingChunkDelivery: null,
          nextAttemptAfterMs: 0,
          consecutiveErrors: 0,
        });
        await watermarkStore
          ?.write(ticket.target, {
            lastDeliveredReply: fullReply,
            lastDeliveredReplyHash: hashText(fullReply),
            transcriptPath: resolvedTranscriptPath,
            ...(typeof info.created_ms === 'number' ? { transcriptCreatedMs: info.created_ms } : {}),
          })
          .catch(() => {});
        logger(
          `retained watch ticket for trailing settled turn target=${ticket.target} thread=${ticket.threadRootId || 'inferred'} trailingChars=${trailingReply.length}`
        );
        return { action: 'final_delivered_trailing_pending', hadDelta: Boolean(delta) };
      }
    }
    const finalTranscriptStat = await statTranscriptFile(resolvedTranscriptPath);
    await watermarkStore
      ?.markDelivered(ticket.target, {
        turn: info.turn,
        statusMs: info.status_ms,
        screenText,
        deliveredReply: fullReply || extractLatestTurnReply(screenText, info.status?.msg || ''),
        transcriptPath: resolvedTranscriptPath,
        transcriptCreatedMs: typeof info.created_ms === 'number' ? info.created_ms : null,
        transcriptMtimeMs: finalTranscriptStat?.mtimeMs ?? null,
        transcriptSize: finalTranscriptStat?.size ?? null,
      })
      .catch(() => {});
    await watchStore.clear(ticket.target);
    return { action: 'final_delivered', hadDelta: Boolean(delta) };
  }

  // Still working: check for settled intermediate progress update while foreground spinner is idle
  const spinnerActive = hasActiveForegroundSpinner(screenText);
  if (!spinnerActive && delta && delta.length >= 6) {
    const prev = stabilityMap.get(ticket.target);
    const nextTicks = prev && prev.delta === delta ? prev.ticks + 1 : 1;
    stabilityMap.set(ticket.target, { delta, ticks: nextTicks });

    const formatted = formatNotifyBody(delta, { target: ticket.target, turn: info.turn, isFinal: false });
    const requiredTicks = formatted.hasCard ? 2 : 3;
    if (nextTicks >= requiredTicks && formatted.text) {
      const fresh = await watchStore.read(ticket.target);
      if (!fresh || fresh.createdAt !== ticket.createdAt) {
        stabilityMap.delete(ticket.target);
        return { action: 'superseded' };
      }

      await attachNewSessionMountCardIfAny({
        formatted,
        hc,
        config,
        roomId: ticket.roomId || '',
        target: ticket.target,
        info,
        seenTerminalAddresses,
        logger,
      });

      const delivery = await deliverUpdate({
        formatted,
        target: ticket.target,
        roomId: ticket.roomId || '',
        threadRootId: ticket.threadRootId || '',
        title: formatted.hasCard ? '有待确认项' : '后台阶段进展',
        urgent: formatted.hasCard,
        notifyRunner,
        richDeliverer,
        logger,
      });
      const nextSentAtMs = supersededSentTurn
        ? Math.max(Number(fresh.sentAtMs) || 0, Number(nativeRes.latestTimestampMs) || nowMs)
        : fresh.sentAtMs;
      await watchStore.write(ticket.target, {
        ...fresh,
        ...(supersededSentTurn ? { sentText: '', sentAtMs: nextSentAtMs } : {}),
        lastDeliveredText: fullReply,
      });
      const progressTranscriptStat = await statTranscriptFile(resolvedTranscriptPath);
      await watermarkStore
        ?.markDelivered(ticket.target, {
          turn: info.turn,
          statusMs: info.status_ms,
          screenText,
          deliveredReply: fullReply,
          transcriptPath: resolvedTranscriptPath,
          transcriptCreatedMs: typeof info.created_ms === 'number' ? info.created_ms : null,
          transcriptMtimeMs: progressTranscriptStat?.mtimeMs ?? null,
          transcriptSize: progressTranscriptStat?.size ?? null,
        })
        .catch(() => {});
      stabilityMap.delete(ticket.target);
      logger(
        `delivered intermediate update target=${ticket.target} mode=${delivery.mode} thread=${ticket.threadRootId || 'inferred'} hasCard=${formatted.hasCard} attachments=${formatted.attachmentCount} chars=${formatted.coreText.length}`
      );
      return { action: 'progress_delivered', hasCard: formatted.hasCard, mode: delivery.mode };
    }
    return { action: 'stabilizing', ticks: nextTicks };
  }

  stabilityMap.delete(ticket.target);
  return { action: 'waiting', spinnerActive };
}

/**
 * Always-on programmatic async-wakeup tracker for every active bound Session Thread.
 * Catches unsolicited wakeups (e.g. `schedule` timers, external notifications, background
 * subagents, or crashed/timed-out ACP turns) WITHOUT relying on the agent remembering
 * to run `chief-notify`.
 */
export async function scanBoundSessionsForAsyncWakeups({
  config,
  activeTicketTargets = new Set(),
  watermarkStore,
  asyncStabilityMap,
  seenTerminalAddresses = null,
  hcClientFactory = createHcClient,
  notifyRunner = runChiefNotify,
  richDeliverer = notifyRunner === runChiefNotify ? triggerRichAsyncDelivery : null,
  processAliveFn = isProcessAlive,
  logger = log,
  nowMs = Date.now(),
}) {
  const projectRoomIds = new Set((config?.projects || []).map((p) => p?.roomId).filter(Boolean));
  const boundRoutes = (config?.routes || []).filter(
    (r) =>
      r?.target &&
      r?.match?.threadRootId &&
      !r?.handedOverTo &&
      (projectRoomIds.size === 0 || projectRoomIds.has(r.match.roomId))
  );
  if (boundRoutes.length === 0) return [];

  const hc = hcClientFactory(config.hcBin || process.env.HERDR_HC_BIN || 'hc');
  const results = [];

  for (const route of boundRoutes) {
    const target = route.target;
    if (activeTicketTargets.has(target)) continue;

    let info;
    try {
      info = await hc.get(target);
    } catch {
      continue;
    }
    if (info?.state !== 'live') continue;
    // Never treat a post-reboot bare shell (`zsh`/`bash` with `status: null`) as an active Chief
    if (isBareShellSession(info)) continue;

    let wm = await watermarkStore.read(target);

    // First-time baseline seed: capture current turn/reply without replaying historical turns
    if (!wm) {
      let screenText = '';
      try {
        const snap = await hc.read(target, Number(config.readHistoryLines) || 200);
        screenText = snap?.text || '';
      } catch {
        screenText = '';
      }
      const nativeSeed = await readNativeTurnReplyWithMeta(info).catch(() => ({
        reply: '',
        transcriptPath: null,
      }));
      const latestReply = nativeSeed.reply || extractLatestTurnReply(screenText, info.status?.msg || '');
      const seedTranscriptStat = await statTranscriptFile(nativeSeed.transcriptPath || '');
      await watermarkStore.markDelivered(target, {
        turn: info.turn,
        statusMs: info.status_ms,
        screenText,
        deliveredReply: latestReply,
        transcriptPath: nativeSeed.transcriptPath || '',
        transcriptCreatedMs: typeof info.created_ms === 'number' ? info.created_ms : null,
        transcriptMtimeMs: seedTranscriptStat?.mtimeMs ?? null,
        transcriptSize: seedTranscriptStat?.size ?? null,
      });
      logger(`seeded async watermark target=${target} turn=${info.turn ?? '?'}`);
      results.push({ target, action: 'seeded' });
      continue;
    }

    // Respect live ACP turn lease while the router process is alive and within ceiling
    if (wm.inLiveAcpTurn) {
      const leaseAge = wm.liveStartedAtMs ? nowMs - wm.liveStartedAtMs : 0;
      if (processAliveFn(wm.acpPid) && leaseAge < MAX_LIVE_LEASE_MS) {
        continue;
      }
      // Router process died mid-turn (e.g. provider_timeout): recover automatically!
      logger(`recovering orphaned live turn lease target=${target} deadPid=${wm.acpPid}`);
      wm = await watermarkStore.clearLiveLease(target);
    }

    const rawStatusState = info.status?.state || 'idle';
    let statusState = rawStatusState;
    let passiveBlocked = false;

    // Proactive blocked-dialog alert: immediately push a 1-tap approval card once per dialog
    if (statusState === 'blocked') {
      let blockedScreen = '';
      try {
        const snap = await hc.read(target, 35);
        blockedScreen = snap?.text || '';
      } catch {
        blockedScreen = '';
      }
      if (isPassiveBlockedStatus(info, blockedScreen)) {
        passiveBlocked = true;
        statusState = 'done';
      } else {
        const blockedKey = Number(info.status_ms) || 1;
        if (wm.lastBlockedStatusMs !== blockedKey) {
          const payload = buildBlockedDialogPayload({ target, info, screenText: blockedScreen, hadIncomingMessage: false });
          const formatted = {
            coreText: payload.text,
            text: `${payload.text}\n\n（也可直接回复 \`!keys enter\` 放行、\`!keys down enter\` 拒绝或 \`!keys esc\` 取消。）`,
            hasCard: true,
            attachmentCount: 0,
            hasRichPayload: true,
            paths: [],
            htmlItems: [],
            cardSpecs: [payload.cardSpec],
            cardFilePaths: [],
          };
          const delivery = await deliverUpdate({
            formatted,
            target,
            roomId: route.match.roomId || '',
            threadRootId: route.match.threadRootId,
            title: '等待终端确认弹窗',
            urgent: true,
            notifyRunner,
            richDeliverer,
            logger,
          });
          await watermarkStore.write(target, { lastBlockedStatusMs: blockedKey });
          logger(`pushed blocked-dialog approval card target=${target} mode=${delivery.mode} thread=${route.match.threadRootId}`);
          results.push({ target, action: 'blocked_notified', mode: delivery.mode });
        }
        asyncStabilityMap.delete(target);
        continue;
      }
    }

    // Proactive media-400 poisoning detection: if the same session hits consecutive
    // INVALID_ARGUMENT (400) media errors, push a 1-tap `/rewind` card once.
    if (statusState === 'error') {
      const errStatusMs = Number(info.status_ms) || 0;
      const errMsg = String(info.status?.msg || '');
      let errScreen = '';
      if (!isMedia400ErrorText(errMsg)) {
        try {
          const errSnap = await hc.read(target, 30);
          errScreen = errSnap?.text || '';
        } catch {
          errScreen = '';
        }
      }
      const isMedia400 = isMedia400ErrorText(`${errMsg}\n${errScreen}`);
      const obs = recordMedia400Observation(wm.media400State, {
        isError: true,
        isMedia400,
        statusMs: errStatusMs,
        turn: info.turn,
        errorSnippet: errMsg || errScreen.split('\n').filter(Boolean).slice(-2).join(' '),
      });
      if (obs.changed) {
        await watermarkStore.write(target, { media400State: obs.nextState });
      }
      if (obs.shouldAlert) {
        const payload = buildMediaRewindCardPayload({
          target,
          info,
          consecutiveCount: obs.nextState.consecutiveCount,
          errorSnippet: obs.nextState.lastErrorSnippet,
        });
        const formatted = {
          coreText: payload.text,
          text: payload.text,
          hasCard: true,
          attachmentCount: 0,
          hasRichPayload: true,
          paths: [],
          htmlItems: [],
          cardSpecs: [payload.cardSpec],
          cardFilePaths: [],
        };
        const delivery = await deliverUpdate({
          formatted,
          target,
          roomId: route.match.roomId || '',
          threadRootId: route.match.threadRootId,
          title: '媒体 400 连续报错 · 建议回退',
          urgent: true,
          notifyRunner,
          richDeliverer,
          logger,
        });
        logger(
          `pushed media-400 rewind card target=${target} count=${obs.nextState.consecutiveCount} mode=${delivery.mode} thread=${route.match.threadRootId}`
        );
        results.push({ target, action: 'media_400_rewind_notified', mode: delivery.mode });
      }
    } else if ((statusState === 'done' || statusState === 'idle') && wm.media400State?.consecutiveCount > 0) {
      const resetObs = recordMedia400Observation(wm.media400State, { isError: false });
      if (resetObs.changed) {
        await watermarkStore.write(target, { media400State: resetObs.nextState });
      }
    }

    const turnAdvanced =
      typeof info.turn === 'number' &&
      typeof wm.lastDeliveredTurn === 'number' &&
      info.turn > wm.lastDeliveredTurn;
    const statusMsAdvanced =
      typeof info.status_ms === 'number' &&
      typeof wm.lastDeliveredStatusMs === 'number' &&
      info.status_ms > wm.lastDeliveredStatusMs;

    const asyncKnownPath = getKnownTranscriptPath(wm, info);
    let transcriptStat = null;
    let transcriptAdvanced = false;
    if (!turnAdvanced && !statusMsAdvanced && asyncKnownPath) {
      transcriptStat = await statTranscriptFile(asyncKnownPath);
      if (transcriptStat) {
        if (
          typeof wm.lastDeliveredTranscriptMtimeMs === 'number' &&
          typeof wm.lastDeliveredTranscriptSize === 'number'
        ) {
          transcriptAdvanced =
            transcriptStat.mtimeMs > wm.lastDeliveredTranscriptMtimeMs ||
            transcriptStat.size !== wm.lastDeliveredTranscriptSize;
        } else {
          const wmUpdatedMs = wm.updatedAt ? Date.parse(wm.updatedAt) : 0;
          transcriptAdvanced = !wmUpdatedMs || transcriptStat.mtimeMs > wmUpdatedMs - 2000;
        }
      }
    }

    // When a CLI keeps `status === 'working'` continuously due to a background timer/command,
    // `hc` never bumps `turn` or `status_ms`. Check transcript growth (fast stat) or, if no
    // transcript path is cached yet, probe the live working session directly.
    const workingWithoutCachedTranscript = statusState === 'working' && !asyncKnownPath;
    if (!turnAdvanced && !statusMsAdvanced && !transcriptAdvanced && !workingWithoutCachedTranscript) {
      continue;
    }

    let snap;
    try {
      snap = await hc.read(target, Number(config.readHistoryLines) || 200);
    } catch {
      continue;
    }
    const screenText = snap?.text || '';

    // If still working in foreground, wait for it to finish or return to idle prompt
    if (statusState === 'working' && !isForegroundPromptIdle(screenText)) {
      asyncStabilityMap.delete(target);
      continue;
    }

    const nativeBatch = await readNativeTurnsSinceWatermark(info, {
      afterReply: wm.lastDeliveredReply || '',
      afterReplyHash: wm.lastDeliveredReplyHash || '',
      afterTimestampMs: Number(wm.lastDeliveredStatusMs) || 0,
      requireSettled: statusState === 'working',
      knownTranscriptPath: asyncKnownPath,
    }).catch(() => ({ turns: [], transcriptPath: null, trailingUnsettled: false, anchorMatched: false }));
    const hasPendingNativeTurns = Array.isArray(nativeBatch.turns) && nativeBatch.turns.length > 0;
    const hasMoreNativeTurns = Array.isArray(nativeBatch.turns) && nativeBatch.turns.length > 1;
    const nativeReplyCandidate = hasPendingNativeTurns ? nativeBatch.turns[0].reply : '';
    const asyncUnsettledWorking =
      statusState === 'working' &&
      Boolean(nativeBatch.transcriptPath) &&
      !hasPendingNativeTurns &&
      Boolean(nativeBatch.trailingUnsettled);
    const latestReply =
      nativeReplyCandidate ||
      (asyncUnsettledWorking || (Boolean(nativeBatch.transcriptPath) && nativeBatch.anchorMatched)
        ? ''
        : extractLatestTurnReply(screenText, passiveBlocked ? '' : (info.status?.msg || '')));
    const asyncTranscriptPath = nativeBatch.transcriptPath || asyncKnownPath;
    const latestTranscriptStat =
      asyncTranscriptPath === asyncKnownPath && transcriptStat
        ? transcriptStat
        : await statTranscriptFile(asyncTranscriptPath);
    const latestHash = hashText(latestReply);
    if (!latestReply || latestHash === wm.lastDeliveredReplyHash) {
      // No new prose yet (e.g. silent status update or background tool log): advance watermark so we don't re-read endlessly
      if (statusState !== 'working') {
        await watermarkStore.markDelivered(target, {
          turn: info.turn,
          statusMs: info.status_ms,
          screenText,
          deliveredReply: wm.lastDeliveredReply || '',
          transcriptPath: asyncTranscriptPath,
          transcriptCreatedMs: typeof info.created_ms === 'number' ? info.created_ms : null,
          transcriptMtimeMs: latestTranscriptStat?.mtimeMs ?? null,
          transcriptSize: latestTranscriptStat?.size ?? null,
        });
      } else if (!asyncUnsettledWorking && latestTranscriptStat && (transcriptAdvanced || !asyncKnownPath)) {
        await watermarkStore.write(target, {
          ...(asyncTranscriptPath
            ? {
                transcriptPath: asyncTranscriptPath,
                ...(typeof info.created_ms === 'number' ? { transcriptCreatedMs: info.created_ms } : {}),
              }
            : {}),
          lastDeliveredTranscriptMtimeMs: latestTranscriptStat.mtimeMs,
          lastDeliveredTranscriptSize: latestTranscriptStat.size,
        });
      }
      asyncStabilityMap.delete(target);
      continue;
    }

    // When reading a distinct new turn from native JSONL transcript, deliver the full turn text
    // rather than diffing against the prior turn's closing line; keep delta extraction for TUI fallback.
    const delta =
      hasPendingNativeTurns && nativeBatch.anchorMatched
        ? latestReply
        : extractDeltaAfterDelivered(latestReply, wm.lastDeliveredReply || '');
    if (!delta) {
      if (statusState !== 'working') {
        await watermarkStore.markDelivered(target, {
          turn: info.turn,
          statusMs: info.status_ms,
          screenText,
          deliveredReply: latestReply,
          transcriptPath: asyncTranscriptPath,
          transcriptCreatedMs: typeof info.created_ms === 'number' ? info.created_ms : null,
          transcriptMtimeMs: latestTranscriptStat?.mtimeMs ?? null,
          transcriptSize: latestTranscriptStat?.size ?? null,
        });
      } else if (latestTranscriptStat) {
        await watermarkStore.write(target, {
          lastDeliveredTranscriptMtimeMs: latestTranscriptStat.mtimeMs,
          lastDeliveredTranscriptSize: latestTranscriptStat.size,
        });
      }
      asyncStabilityMap.delete(target);
      continue;
    }

    // Dedupe if Chief itself manually called `chief-notify` during this exact async wakeup
    if (
      typeof wm.lastManualNotifyAtMs === 'number' &&
      nowMs - wm.lastManualNotifyAtMs < 60000 &&
      (!info.status_ms || wm.lastManualNotifyAtMs >= info.status_ms - 15000)
    ) {
      await watermarkStore.markDelivered(target, {
        turn: info.turn,
        statusMs: info.status_ms,
        screenText,
        deliveredReply: latestReply,
      });
      asyncStabilityMap.delete(target);
      logger(`suppressed duplicate async push target=${target}: Chief already ran chief-notify`);
      results.push({ target, action: 'deduped_manual_notify' });
      continue;
    }

    // If status is still 'working' (idle prompt with background tasks), require 2 stable ticks (~8s)
    if (statusState === 'working') {
      const prev = asyncStabilityMap.get(target);
      const ticks = prev && prev.delta === delta ? prev.ticks + 1 : 1;
      asyncStabilityMap.set(target, { delta, ticks });
      if (ticks < 2) {
        results.push({ target, action: 'stabilizing' });
        continue;
      }
    }

    // Re-check lease right before sending in case a live Kylon turn just started
    const latestWm = await watermarkStore.read(target);
    if (latestWm?.inLiveAcpTurn && processAliveFn(latestWm.acpPid)) {
      asyncStabilityMap.delete(target);
      continue;
    }

    const formatted = formatNotifyBody(delta, {
      target,
      turn: info.turn,
      isFinal: statusState !== 'working',
    });
    await attachNewSessionMountCardIfAny({
      formatted,
      hc,
      config,
      roomId: route.match.roomId || '',
      target,
      info,
      seenTerminalAddresses,
      logger,
    });
    if (formatted.text || formatted.hasRichPayload) {
      const title = formatted.hasCard ? '异步更新（待确认）' : '异步任务更新';
      const delivery = await deliverUpdate({
        formatted,
        target,
        roomId: route.match.roomId || '',
        threadRootId: route.match.threadRootId,
        title,
        urgent: true,
        notifyRunner,
        richDeliverer,
        logger,
      });
      logger(
        `pushed unsolicited async wakeup target=${target} mode=${delivery.mode} turn=${info.turn ?? '?'} thread=${route.match.threadRootId} hasCard=${formatted.hasCard} attachments=${formatted.attachmentCount} chars=${formatted.coreText.length}`
      );
      results.push({
        target,
        action: 'async_delivered',
        mode: delivery.mode,
        hasCard: formatted.hasCard,
        attachmentCount: formatted.attachmentCount,
      });
    }

    if (hasMoreNativeTurns) {
      // More completed turns are waiting right behind this one: advance the reply anchor now
      // without stamping EOF turn/statusMs/transcriptSize so the very next tick delivers the next turn in order.
      await watermarkStore.write(target, {
        lastDeliveredReply: String(latestReply || '').slice(-4000),
        lastDeliveredReplyHash: hashText(latestReply),
        ...(asyncTranscriptPath
          ? {
              transcriptPath: asyncTranscriptPath,
              ...(typeof info.created_ms === 'number' ? { transcriptCreatedMs: info.created_ms } : {}),
            }
          : {}),
      });
    } else {
      const deliveredTranscriptStat = await statTranscriptFile(asyncTranscriptPath);
      await watermarkStore.markDelivered(target, {
        turn: info.turn,
        statusMs: info.status_ms,
        screenText,
        deliveredReply: latestReply,
        transcriptPath: asyncTranscriptPath,
        transcriptCreatedMs: typeof info.created_ms === 'number' ? info.created_ms : null,
        transcriptMtimeMs: deliveredTranscriptStat?.mtimeMs ?? null,
        transcriptSize: deliveredTranscriptStat?.size ?? null,
        resumeMeta: captureResumeMeta({
          info,
          transcriptPath: asyncTranscriptPath,
          project: (config?.projects || []).find((p) => p?.roomId === route.match?.roomId) || null,
          existingMeta: wm?.resumeMeta,
        }),
      });
    }
    asyncStabilityMap.delete(target);
  }

  return results;
}

/**
 * Scan all live child (and grandchild) terminals owned by any thread-bound Chief and bubble
 * any `blocked` permission/confirmation dialog directly into the owning Chief's Kylon Thread
 * as a 1-tap approval card targeted at that exact child terminal.
 *
 * Runs even while the parent Chief is `working` or in a live ACP turn (e.g. sitting in `hc wait`),
 * skips children that already have their own dedicated thread route, and dedupes once per
 * `(childAddress, status_ms)` in the parent Chief's watermark.
 */
export async function scanChildBlockedDialogs({
  config,
  watermarkStore,
  hcClientFactory = createHcClient,
  notifyRunner = runChiefNotify,
  richDeliverer = notifyRunner === runChiefNotify ? triggerRichAsyncDelivery : null,
  logger = log,
  nowMs = Date.now(),
  debounceMs = CHILD_BLOCKED_DEBOUNCE_MS,
  childBlockedSince = null,
}) {
  const routes = Array.isArray(config?.routes) ? config.routes : [];
  const threadRoutes = routes.filter((r) => r?.target && r?.match?.threadRootId);
  if (threadRoutes.length === 0) return [];

  const hc = hcClientFactory(config.hcBin || process.env.HERDR_HC_BIN || 'hc');
  if (typeof hc.list !== 'function') return [];

  let terminals;
  try {
    terminals = await hc.list();
  } catch {
    return [];
  }
  if (!Array.isArray(terminals) || terminals.length === 0) return [];

  const byAddress = new Map();
  const liveAddresses = new Set();
  for (const t of terminals) {
    if (!t?.address) continue;
    byAddress.set(t.address, t);
    if (t.state === 'live') liveAddresses.add(t.address);
  }

  // Map bound Chief routes by their live address AND name
  const routeByKey = new Map();
  const boundTargets = new Set();
  for (const r of threadRoutes) {
    boundTargets.add(r.target);
    routeByKey.set(r.target, r);
    const matchedTerm = terminals.find((t) => t?.state === 'live' && (t.name === r.target || t.address === r.target));
    if (matchedTerm?.address) {
      boundTargets.add(matchedTerm.address);
      routeByKey.set(matchedTerm.address, r);
    }
  }

  const results = [];
  for (const term of terminals) {
    if (!term?.address || term.state !== 'live') continue;
    if (!term.parent) continue;

    // Skip if this terminal already has its own dedicated Kylon thread route
    if (boundTargets.has(term.address) || (term.name && boundTargets.has(term.name))) continue;

    const listStatus = typeof term.status === 'string' ? term.status : term.status?.state || '';
    if (listStatus !== 'blocked') continue;

    // Walk up the parent chain (max depth 5) to find the owning bound Chief route
    let ownerRoute = null;
    let curParent = String(term.parent).trim();
    const visited = new Set([term.address]);
    for (let depth = 0; depth < 5 && curParent; depth++) {
      if (visited.has(curParent)) break;
      visited.add(curParent);
      if (routeByKey.has(curParent)) {
        ownerRoute = routeByKey.get(curParent);
        break;
      }
      const pNode = byAddress.get(curParent);
      if (!pNode?.parent) break;
      curParent = String(pNode.parent).trim();
    }
    if (!ownerRoute) continue;

    let childInfo;
    try {
      childInfo = await hc.get(term.address);
    } catch {
      continue;
    }
    if (childInfo?.state !== 'live' || childInfo?.status?.state !== 'blocked') continue;

    const blockedKey = Number(childInfo.status_ms) || 1;
    const parentTarget = ownerRoute.target;
    const parentWm = (await watermarkStore?.read(parentTarget).catch(() => null)) || {};
    const prevAlerts =
      parentWm.blockedChildAlerts && typeof parentWm.blockedChildAlerts === 'object'
        ? parentWm.blockedChildAlerts
        : {};
    if (prevAlerts[term.address] === blockedKey) {
      continue;
    }

    // Debounce transient startup/worktree trust popups (default 20s) so a parent Chief has time
    // to auto-clear its own worktree trust dialog via `hc keys` without waking the user on mobile.
    if (debounceMs > 0) {
      let sinceMs = typeof childInfo.status_ms === 'number' && childInfo.status_ms > 0 ? childInfo.status_ms : 0;
      if (sinceMs <= 0 || sinceMs > nowMs + 5000) {
        if (childBlockedSince) {
          const prev = childBlockedSince.get(term.address);
          if (prev && prev.key === blockedKey) {
            sinceMs = prev.firstSeenMs;
          } else {
            sinceMs = nowMs;
            childBlockedSince.set(term.address, { key: blockedKey, firstSeenMs: nowMs });
          }
        } else {
          sinceMs = nowMs;
        }
      }
      if (nowMs - sinceMs < debounceMs) {
        continue;
      }
    }

    let blockedScreen = '';
    try {
      const snap = await hc.read(term.address, 35);
      blockedScreen = snap?.text || '';
    } catch {
      blockedScreen = '';
    }
    if (isPassiveBlockedStatus(childInfo, blockedScreen)) {
      continue;
    }

    const payload = buildBlockedDialogPayload({
      target: parentTarget,
      info: childInfo,
      screenText: blockedScreen,
      hadIncomingMessage: false,
      parentTarget,
      childAddress: term.address,
    });
    const childLabel = childInfo.name && childInfo.name !== term.address ? `${childInfo.name}（${term.address}）` : term.address;
    const formatted = {
      coreText: payload.text,
      text: `${payload.text}\n\n（如需在终端手动操作，可针对子代理 \`${term.address}\` 放行；或直接点下方卡片一键确认。）`,
      hasCard: true,
      attachmentCount: 0,
      hasRichPayload: true,
      paths: [],
      htmlItems: [],
      cardSpecs: [payload.cardSpec],
      cardFilePaths: [],
    };
    const delivery = await deliverUpdate({
      formatted,
      target: parentTarget,
      roomId: ownerRoute.match.roomId || '',
      threadRootId: ownerRoute.match.threadRootId,
      title: `子代理 ${childLabel} 等待确认弹窗`,
      urgent: true,
      notifyRunner,
      richDeliverer,
      logger,
    });

    // Prune dead child addresses while recording this alert
    const nextAlerts = {};
    for (const [addr, ts] of Object.entries(prevAlerts)) {
      if (liveAddresses.has(addr)) nextAlerts[addr] = ts;
    }
    nextAlerts[term.address] = blockedKey;
    await watermarkStore?.write(parentTarget, { blockedChildAlerts: nextAlerts }).catch(() => {});

    logger(
      `bubbled child blocked-dialog approval card child=${term.address} (${childInfo.name || 'unnamed'}) parent=${parentTarget} mode=${delivery.mode} thread=${ownerRoute.match.threadRootId}`
    );
    results.push({
      parentTarget,
      childAddress: term.address,
      childName: childInfo.name || '',
      action: 'child_blocked_notified',
      mode: delivery.mode,
    });
  }

  return results;
}

/**
 * Scan for newly started named top-level `hc` sessions inside registered project repos
 * (where `project.autoAttachNamedSessions === true`) and automatically open their dedicated
 * Kylon Thread via `chief-thread open` after a short grace period.
 */
export async function scanForNewAutoAttachSessions({
  config,
  seenTerminalAddresses,
  hcClientFactory = createHcClient,
  threadSpawner = runChiefThread,
  logger = log,
  nowMs = Date.now(),
  graceMs = AUTO_ATTACH_GRACE_MS,
}) {
  const enabledProjects = (config?.projects || []).filter((p) => p?.autoAttachNamedSessions && p?.repoPath);
  if (enabledProjects.length === 0) return [];

  const hc = hcClientFactory(config.hcBin || process.env.HERDR_HC_BIN || 'hc');
  const terminals = await hc.list();
  const attached = [];

  for (const term of terminals) {
    if (!term?.address || term.state !== 'live') continue;
    if (seenTerminalAddresses.has(term.address)) continue;

    if (!term.name) {
      seenTerminalAddresses.add(term.address);
      continue;
    }

    const project = resolveProjectByCwd(config, term.cwd);
    if (!project || !project.autoAttachNamedSessions) {
      seenTerminalAddresses.add(term.address);
      continue;
    }

    let info;
    try {
      info = await hc.get(term.name);
    } catch {
      continue;
    }

    if (info?.state !== 'live') {
      seenTerminalAddresses.add(term.address);
      continue;
    }

    if (info.parent !== null && info.parent !== undefined) {
      seenTerminalAddresses.add(term.address);
      continue;
    }

    if (
      info.labels?.kylon_thread ||
      info.labels?.kylon_bind ||
      info.labels?.kylon_origin === 'kylon_new' ||
      findRouteForTarget(config, { roomId: project.roomId, roomName: project.roomName, target: term.name })
    ) {
      seenTerminalAddresses.add(term.address);
      continue;
    }

    if (typeof info.created_ms === 'number' && nowMs - info.created_ms < graceMs) {
      continue;
    }

    seenTerminalAddresses.add(term.address);
    const roomRef = project.roomName || project.roomId;
    const title = `${term.name} — ${roomRef}`;
    try {
      const res = await threadSpawner(['open', term.name, '--room', roomRef, '--title', title]);
      logger(`auto-attached new named Mac session target=${term.name} address=${term.address} room=${roomRef} ok=${res?.ok}`);
      attached.push({ target: term.name, address: term.address, room: roomRef });
    } catch (err) {
      logger(`auto-attach failed target=${term.name} room=${roomRef}: ${err.message}`);
    }
  }

  return attached;
}

async function runDaemon() {
  const watchStore = createWatchStore();
  const watermarkStore = createWatermarkStore();
  const stabilityMap = new Map();
  const asyncStabilityMap = new Map();
  const childBlockedSince = new Map();
  const seenTerminalAddresses = new Set();

  try {
    const cfg = await loadConfig();
    const hc = createHcClient(cfg.hcBin || process.env.HERDR_HC_BIN || 'hc');
    const initial = await hc.list();
    for (const t of initial) {
      if (t?.address) seenTerminalAddresses.add(t.address);
    }
    log(
      `herdr-watchd started pid=${process.pid} watchDir=${watchStore.baseDir} watermarkDir=${watermarkStore.baseDir} baselineTerminals=${seenTerminalAddresses.size}`
    );
  } catch (err) {
    log(`herdr-watchd started pid=${process.pid} baseline warning: ${err.message}`);
  }

  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const config = await loadConfig().catch(() => null);
      const tickets = await watchStore.list();
      const activeTicketTargets = new Set(tickets.map((t) => t?.target).filter(Boolean));
      for (const ticket of tickets) {
        try {
          await processWatchTicket(ticket, {
            watchStore,
            watermarkStore,
            stabilityMap,
            config,
            seenTerminalAddresses,
          });
        } catch (err) {
          log(`ticket error target=${ticket?.target}: ${err.message}`);
        }
      }

      if (config) {
        try {
          await scanBoundSessionsForAsyncWakeups({
            config,
            activeTicketTargets,
            watermarkStore,
            asyncStabilityMap,
            seenTerminalAddresses,
          });
          await scanChildBlockedDialogs({ config, watermarkStore, childBlockedSince });
          await scanForNewAutoAttachSessions({ config, seenTerminalAddresses });
        } catch (err) {
          log(`watchd scan error: ${err.message}`);
        }
      }
    } finally {
      busy = false;
    }
  };

  setInterval(() => {
    void tick();
  }, POLL_INTERVAL_MS);
  void tick();
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('herdr-watchd.mjs')) {
  void runDaemon();
}
