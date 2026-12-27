import { mkdir, readFile, writeFile, readdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { uploadLocalFiles } from './attachments.mjs';
import { rewriteLocalFileLinks } from './local-file-links.mjs';
import { publishRichUi } from './ui-cards.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ASYNC_DELIVERY_DIR = process.env.HERDR_DATA_DIR
  ? resolve(process.env.HERDR_DATA_DIR, '.async-deliveries')
  : resolve(__dirname, '../.async-deliveries');
const DEFAULT_OWNER_USER_ID = process.env.KYLON_OWNER_USER_ID || '';
const EVENT_ID_RE = /^[A-Za-z0-9._-]{8,96}$/;
const NONCE_RE = /^[a-f0-9]{16,64}$/i;
const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;
const PRUNE_AGE_MS = 2 * 60 * 60 * 1000;

function runExec(bin, args, { timeoutMs = 120000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    execFile(bin, args, { maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || stdout || err.message).trim()));
        return;
      }
      resolvePromise(stdout);
    });
  });
}

function safeNonceEquals(a, b) {
  const bufA = Buffer.from(String(a || '').toLowerCase(), 'utf8');
  const bufB = Buffer.from(String(b || '').toLowerCase(), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Local disk manifest store for rich async deliveries staged by `herdr-watchd` / `chief-notify`
 * and claimed cryptographically by Coding Chief (`herdr-acp-router`) on webhook wakeups.
 */
export function createAsyncDeliveryStore(dir = DEFAULT_ASYNC_DELIVERY_DIR) {
  async function ensureDir() {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  function filePathFor(eventId) {
    if (!EVENT_ID_RE.test(String(eventId || ''))) {
      throw new Error(`Invalid async delivery eventId: ${eventId}`);
    }
    return join(dir, `${eventId}.json`);
  }

  async function pruneStale(nowMs = Date.now()) {
    try {
      const files = await readdir(dir);
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const fp = join(dir, f);
        try {
          const parsed = JSON.parse(await readFile(fp, 'utf8'));
          const age = nowMs - (Number(parsed?.createdAtMs) || 0);
          if (age > PRUNE_AGE_MS) {
            await unlink(fp).catch(() => {});
          }
        } catch {
          // Ignore malformed/in-flight files
        }
      }
    } catch {
      // Ignore missing dir
    }
  }

  return {
    dir,

    async stage(manifest = {}, { nowMs = Date.now() } = {}) {
      await ensureDir();
      const eventId =
        typeof manifest.eventId === 'string' && EVENT_ID_RE.test(manifest.eventId.trim())
          ? manifest.eventId.trim()
          : `ad_${nowMs}_${randomBytes(4).toString('hex')}`;
      const nonce =
        typeof manifest.nonce === 'string' && NONCE_RE.test(manifest.nonce.trim())
          ? manifest.nonce.trim().toLowerCase()
          : randomBytes(16).toString('hex');

      const record = {
        eventId,
        nonce,
        target: String(manifest.target || '').trim(),
        roomId: String(manifest.roomId || '').trim(),
        threadRootId: String(manifest.threadRootId || '').trim(),
        title: String(manifest.title || '').trim(),
        text: String(manifest.text || '').trim(),
        urgent: Boolean(manifest.urgent),
        mentionUserId: String(manifest.mentionUserId || DEFAULT_OWNER_USER_ID).trim(),
        attachmentPaths: Array.isArray(manifest.attachmentPaths) ? manifest.attachmentPaths.filter(Boolean) : [],
        htmlItems: Array.isArray(manifest.htmlItems) ? manifest.htmlItems.filter(Boolean) : [],
        cardSpecs: Array.isArray(manifest.cardSpecs) ? manifest.cardSpecs.filter(Boolean) : [],
        cardFilePaths: Array.isArray(manifest.cardFilePaths) ? manifest.cardFilePaths.filter(Boolean) : [],
        createdAt: new Date(nowMs).toISOString(),
        createdAtMs: nowMs,
        consumedAt: null,
        status: 'staged',
      };

      const fp = filePathFor(eventId);
      await writeFile(fp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
      await pruneStale(nowMs);
      return { eventId, nonce, manifestPath: fp, record };
    },

    async claimAndVerify(eventId, nonce, { maxAgeMs = DEFAULT_MAX_AGE_MS, nowMs = Date.now() } = {}) {
      if (!EVENT_ID_RE.test(String(eventId || '')) || !NONCE_RE.test(String(nonce || ''))) {
        return { ok: false, reason: 'invalid_format' };
      }
      const fp = filePathFor(eventId);
      let record;
      try {
        record = JSON.parse(await readFile(fp, 'utf8'));
      } catch {
        return { ok: false, reason: 'not_found' };
      }
      if (!safeNonceEquals(record?.nonce, nonce)) {
        return { ok: false, reason: 'nonce_mismatch' };
      }
      const ageMs = nowMs - (Number(record?.createdAtMs) || 0);
      if (ageMs < -60_000 || ageMs > maxAgeMs) {
        return { ok: false, reason: 'expired' };
      }
      if (record.consumedAt) {
        return { ok: true, duplicate: true, record };
      }
      const claimed = {
        ...record,
        consumedAt: new Date(nowMs).toISOString(),
        status: 'claimed',
      };
      await writeFile(fp, JSON.stringify(claimed, null, 2) + '\n', { mode: 0o600 });
      return { ok: true, duplicate: false, record: claimed };
    },

    async markDelivered(eventId, summary = {}, { nowMs = Date.now() } = {}) {
      try {
        const fp = filePathFor(eventId);
        const record = JSON.parse(await readFile(fp, 'utf8'));
        const updated = {
          ...record,
          status: 'delivered',
          deliveredAt: new Date(nowMs).toISOString(),
          deliverySummary: summary,
        };
        await writeFile(fp, JSON.stringify(updated, null, 2) + '\n', { mode: 0o600 });
      } catch {
        // Best-effort status update
      }
    },

    async unclaimOnError(eventId, errorMessage = '') {
      try {
        const fp = filePathFor(eventId);
        const record = JSON.parse(await readFile(fp, 'utf8'));
        const updated = {
          ...record,
          consumedAt: null,
          status: 'failed',
          lastError: String(errorMessage || '').slice(0, 300),
        };
        await writeFile(fp, JSON.stringify(updated, null, 2) + '\n', { mode: 0o600 });
      } catch {
        // Best-effort rollback
      }
    },
  };
}

/**
 * Extract `{ eventId, nonce }` from a webhook-triggered external instruction Automation prompt
 * marked with `[herdr-async-deliver]`.
 */
export function extractAsyncDeliveryTrigger(rawPromptText) {
  const raw = String(rawPromptText || '');
  if (!raw.includes('[herdr-async-deliver]')) {
    return null;
  }

  // Handle standard JSON, backslash-escaped JSON, or key: value lines
  const eventMatch =
    raw.match(/\\?"eventId\\?"\s*:\s*\\?"([A-Za-z0-9._-]{8,96})\\?"/) ||
    raw.match(/\beventId\s*[:=]\s*["']?([A-Za-z0-9._-]{8,96})["']?/);
  const nonceMatch =
    raw.match(/\\?"nonce\\?"\s*:\s*\\?"([a-fA-F0-9]{16,64})\\?"/) ||
    raw.match(/\bnonce\s*[:=]\s*["']?([a-fA-F0-9]{16,64})["']?/);

  if (!eventMatch || !nonceMatch) {
    return { markerPresent: true, eventId: eventMatch?.[1] || '', nonce: nonceMatch?.[1] || '' };
  }

  return {
    markerPresent: true,
    eventId: eventMatch[1],
    nonce: nonceMatch[1].toLowerCase(),
  };
}

const MAX_THREAD_MSG_CHARS = 12000;

function splitThreadMsgChunks(text, maxChars = MAX_THREAD_MSG_CHARS) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const chunks = [];
  let remaining = clean;
  while (remaining.length > maxChars) {
    const win = remaining.slice(0, maxChars);
    let cut = win.lastIndexOf('\n\n');
    if (cut < Math.floor(maxChars * 0.45)) cut = win.lastIndexOf('\n');
    if (cut < Math.floor(maxChars * 0.45)) cut = maxChars;
    const piece = remaining.slice(0, cut).trimEnd();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function formatDeliveredThreadMessage(manifest, warnings = []) {
  const target = String(manifest.target || 'chief').trim();
  const title = String(manifest.title || '').trim();
  const body = String(manifest.text || '').trim();
  const prefix = manifest.urgent && manifest.mentionUserId ? `@${manifest.mentionUserId} ` : '';

  const tagRe = new RegExp(`^\\[${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\b`);
  const headerParts = [`[${target}]`];
  if (title) headerParts.push(title);

  let mainText;
  if (!body) {
    const fallbackNote =
      (manifest.cardSpecs?.length || manifest.cardFilePaths?.length)
        ? '请查看本轮附件与下方交互卡片。'
        : '本轮本地附件已上传。';
    mainText = `${prefix}${headerParts.join(' · ')}\n${fallbackNote}`;
  } else if (tagRe.test(body) && !title) {
    mainText = `${prefix}${body}`;
  } else {
    mainText = `${prefix}${headerParts.join(' · ')}\n${body}`;
  }

  if (warnings.length > 0) {
    const warnBlock = warnings.map((w) => `- ${w}`).join('\n');
    return `${mainText}\n\n（部分富媒体处理提示：\n${warnBlock}）`;
  }
  return mainText;
}

/**
 * Handle a verified local-disk async rich-delivery webhook activation inside Coding Chief ACP.
 * Uploads all local attachments (PNGs/videos/files), posts them inline inside the target Thread
 * with `--notify-only` (zero loop), and immediately renders any KYLON_HTML & KYLON_CARD natively
 * inside that Thread. Always returns `{ handled: true, silent: true }` so the Automation exits cleanly.
 */
export async function tryHandleVerifiedAsyncDelivery({
  rawPromptText,
  parsed,
  config,
  asyncDeliveryStore = createAsyncDeliveryStore(),
  kylonBin = config?.kylonBin || process.env.KYLON_BIN || 'kylon',
  exec = runExec,
  uploadFilesFn = uploadLocalFiles,
  publishRichUiFn = publishRichUi,
  logger = () => {},
} = {}) {
  const triggerSourceText = parsed?.isKylonEnvelope ? parsed.userText || '' : rawPromptText;
  const trigger = extractAsyncDeliveryTrigger(triggerSourceText);
  if (!trigger) {
    return { handled: false };
  }

  if (!trigger.eventId || !trigger.nonce) {
    logger(`async delivery marker present but missing eventId/nonce (eventId=${trigger.eventId || 'none'})`);
    return { handled: true, silent: true, status: 'ignored_incomplete' };
  }

  const claim = await asyncDeliveryStore.claimAndVerify(trigger.eventId, trigger.nonce);
  if (!claim.ok) {
    logger(`rejected async delivery eventId=${trigger.eventId} reason=${claim.reason}`);
    return { handled: true, silent: true, status: `rejected_${claim.reason}` };
  }
  if (claim.duplicate) {
    logger(`suppressed duplicate async delivery eventId=${trigger.eventId}`);
    return { handled: true, silent: true, status: 'duplicate' };
  }

  const manifest = claim.record;
  const workspaceId = parsed?.workspaceId || process.env.KYLON_WORKSPACE_ID || '';
  const roomId = manifest.roomId || parsed?.roomId || process.env.KYLON_ROOM_ID || '';
  const threadRootId = manifest.threadRootId || parsed?.threadRootId || '';

  if (!workspaceId || !roomId) {
    await asyncDeliveryStore.unclaimOnError(trigger.eventId, 'Missing workspaceId or roomId');
    logger(`async delivery failed eventId=${trigger.eventId}: missing workspaceId/roomId`);
    return { handled: true, silent: true, status: 'missing_scope' };
  }

  const ctx = { workspaceId, roomId, threadRootId };
  let postedMessage = false;

  try {
    // 1. Upload validated local attachments directly into the target Room
    const { uploadedIds, uploadedByPath, warnings: uploadWarnings } = await uploadFilesFn({
      paths: manifest.attachmentPaths || [],
      ctx,
      kylonBin,
      logger,
      exec,
    });

    // 1b. Rewrite local `file://` markdown links into Kylon preview links (for readable
    //     docs/media) or clean inline code (for source files / missing / sensitive paths).
    let rewrittenManifestText = manifest.text || '';
    if (rewrittenManifestText.includes('file://')) {
      const rewritten = await rewriteLocalFileLinks({
        text: rewrittenManifestText,
        ctx,
        kylonBin,
        exec,
        uploadFilesFn,
        preUploadedByPath: uploadedByPath || {},
        logger,
      });
      rewrittenManifestText = rewritten.text;
    }

    const resolvedMentionUserId =
      manifest.mentionUserId ||
      (Array.isArray(config?.allowedUserIds) ? String(config.allowedUserIds[0] || '').trim() : '') ||
      DEFAULT_OWNER_USER_ID;
    const effectiveManifest = {
      ...manifest,
      text: rewrittenManifestText,
      mentionUserId: resolvedMentionUserId,
    };

    // 2. Post the main message + inline attachments into the Session Thread (`--notify-only` avoids loops)
    const msgText = formatDeliveredThreadMessage(effectiveManifest, uploadWarnings);
    const msgChunks = splitThreadMsgChunks(msgText, MAX_THREAD_MSG_CHARS);

    if (threadRootId) {
      for (let i = 0; i < msgChunks.length; i++) {
        const chunkBody = msgChunks.length > 1 && i > 0 ? `（续 ${i + 1}/${msgChunks.length}）\n${msgChunks[i]}` : msgChunks[i];
        const msgArgs = [
          'workspace',
          'thread',
          'msg',
          '--scope-workspace',
          workspaceId,
          '--scope-room',
          roomId,
          '--root',
          threadRootId,
          '--text',
          chunkBody,
          '--notify-only',
          '--json',
        ];
        if (i === 0 && uploadedIds.length > 0) {
          msgArgs.push('--file-ids', uploadedIds.join(','));
        }
        if (i === 0 && effectiveManifest.urgent && effectiveManifest.mentionUserId) {
          msgArgs.push('--mentions', effectiveManifest.mentionUserId);
        }
        await exec(kylonBin, msgArgs, { timeoutMs: 30000 });
        postedMessage = true;
      }
      logger(
        `async delivery posted thread msg eventId=${trigger.eventId} thread=${threadRootId} chunks=${msgChunks.length} files=${uploadedIds.length} urgent=${manifest.urgent}`
      );
    } else {
      // Room-level fallback if no threadRootId was provided
      for (let i = 0; i < msgChunks.length; i++) {
        const chunkBody = msgChunks.length > 1 && i > 0 ? `（续 ${i + 1}/${msgChunks.length}）\n${msgChunks[i]}` : msgChunks[i];
        const msgArgs = [
          'workspace',
          'message',
          'send',
          '--scope-workspace',
          workspaceId,
          '--scope-room',
          roomId,
          '--text',
          chunkBody,
        ];
        if (i === 0 && uploadedIds.length > 0) {
          msgArgs.push('--file-ids', uploadedIds.join(','));
        }
        await exec(kylonBin, msgArgs, { timeoutMs: 30000 });
        postedMessage = true;
      }
      logger(`async delivery posted room msg eventId=${trigger.eventId} room=${roomId} chunks=${msgChunks.length} files=${uploadedIds.length}`);
    }

    // 3. Publish KYLON_HTML inline previews and native interactive KYLON_CARD right below in the same Thread!
    const uiRes = await publishRichUiFn({
      htmlItems: manifest.htmlItems || [],
      cardSpecs: manifest.cardSpecs || [],
      cardFilePaths: manifest.cardFilePaths || [],
      ctx,
      passRootFlag: Boolean(threadRootId),
      kylonBin,
      logger,
      exec,
    });

    if (uiRes.warnings?.length > 0 && threadRootId) {
      logger(`async delivery ui warnings eventId=${trigger.eventId}: ${uiRes.warnings.join('; ')}`);
    }

    const summary = {
      postedMessage,
      uploadedFiles: uploadedIds.length,
      htmlPublished: uiRes.htmlPublished || 0,
      cardsPublished: uiRes.cardsPublished || 0,
      warnings: [...uploadWarnings, ...(uiRes.warnings || [])],
    };
    await asyncDeliveryStore.markDelivered(trigger.eventId, summary);
    logger(
      `async delivery completed eventId=${trigger.eventId} target=${manifest.target} files=${summary.uploadedFiles} html=${summary.htmlPublished} cards=${summary.cardsPublished}`
    );

    return { handled: true, silent: true, status: 'delivered', summary };
  } catch (err) {
    logger(`async delivery execution error eventId=${trigger.eventId} postedMessage=${postedMessage}: ${err.message}`);
    if (!postedMessage) {
      await asyncDeliveryStore.unclaimOnError(trigger.eventId, err.message);
    }
    return { handled: true, silent: true, status: 'error', error: err.message };
  }
}
