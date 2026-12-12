import { execFile } from 'node:child_process';
import { stripLeadingMentions } from './prompt-parser.mjs';

function parseTrailingJson(output) {
  const idx = output.indexOf('{');
  if (idx === -1) {
    throw new Error(`Expected JSON output, got: ${output.slice(0, 120)}`);
  }
  return JSON.parse(output.slice(idx));
}

function runKylon(bin, args, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        const rawErr = (stderr || err.message || stdout || '').trim();
        reject(new Error(rawErr.length > 300 ? `${rawErr.slice(0, 300)}…` : rawErr));
        return;
      }
      resolve(stdout);
    });
  });
}

async function fetchThreadTailViaRest(ctx, { fetchImpl = fetch, tailCount = 15 } = {}) {
  const apiBase = (process.env.P2_API_BASE || process.env.KYLON_WORKSPACE_API_URL || '').replace(/\/+$/, '');
  const token = process.env.KYLON_API_TOKEN || '';
  if (!apiBase || !token || !ctx?.workspaceId || !ctx?.roomId || !ctx?.threadRootId) {
    return null;
  }
  const headers = { Authorization: `Bearer ${token}` };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const metaResp = await fetchImpl(
      `${apiBase}/workspaces/${ctx.workspaceId}/rooms/${ctx.roomId}/messages/${ctx.threadRootId}`,
      { headers, signal: ctrl.signal }
    );
    if (!metaResp.ok) return null;
    const metaJson = await metaResp.json();
    const msg = metaJson?.message || metaJson?.details?.message || metaJson;
    const maxSeq = Number(msg?.maxThreadSeq ?? msg?.replyCount ?? 0);
    const afterSeq = Math.max(0, maxSeq - tailCount);
    const threadResp = await fetchImpl(
      `${apiBase}/workspaces/${ctx.workspaceId}/rooms/${ctx.roomId}/messages/${ctx.threadRootId}/thread?after_seq=${afterSeq}&limit=${tailCount + 5}`,
      { headers, signal: ctrl.signal }
    );
    if (!threadResp.ok) return null;
    const threadJson = await threadResp.json();
    const replies = threadJson?.replies || threadJson?.details?.replies;
    return Array.isArray(replies) ? replies : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export const DEFAULT_ICONS = {
  working: 'eyes',
  queued: 'alarm',
  done: 'white_check',
  interrupting: 'fire',
};

/**
 * Pure helper: find human (or test non-self agent) messages strictly newer than `currentMessageId`.
 */
export function findNewerHumanMessages({
  items,
  currentMessageId,
  newestFirst = false,
  allowNonHuman = false,
  selfAgentId = null,
}) {
  if (!Array.isArray(items) || !currentMessageId) return [];
  const idx = items.findIndex((m) => m && m.id === currentMessageId);
  if (idx === -1) return [];

  const slice = newestFirst ? items.slice(0, idx).reverse() : items.slice(idx + 1);
  return slice.filter((m) => {
    if (!m || !m.id || m.id === currentMessageId) return false;
    if (m.senderType === 'human') return true;
    if (allowNonHuman && m.senderType === 'agent' && (!selfAgentId || m.senderUserId !== selfAgentId)) {
      return true;
    }
    return false;
  });
}

/**
 * Best-effort Kylon reaction client + trigger message ID resolver.
 * Zero idle polling; reacts directly on real Kylon push transitions (⏰ / 👀 / 🔥 / ✅).
 */
export function createKylonFeedback({
  kylonBin = process.env.KYLON_BIN || 'kylon',
  icons = DEFAULT_ICONS,
  stripMentions = [],
  allowNonHuman = false,
  selfAgentId = process.env.KYLON_AGENT_ID || null,
  pollIntervalMs = 2500,
  logger = () => {},
  exec = runKylon,
} = {}) {
  const mergedIcons = { ...DEFAULT_ICONS, ...(icons || {}) };

  function scopeArgs({ workspaceId, roomId }) {
    const args = [];
    if (workspaceId) args.push('--scope-workspace', workspaceId);
    if (roomId) args.push('--scope-room', roomId);
    return args;
  }

  async function addReaction(ctx, messageId, key) {
    if (!ctx?.workspaceId || !ctx?.roomId || !messageId || !key) return;
    try {
      await exec(kylonBin, [
        'workspace',
        'reaction',
        'add',
        '--message',
        messageId,
        '--key',
        key,
        ...scopeArgs(ctx),
      ]);
      logger(`reaction add ok (${key}) on ${messageId}`);
    } catch (err) {
      logger(`reaction add (${key}) on ${messageId} failed: ${err.message}`);
    }
  }

  async function removeReaction(ctx, messageId, key, { retry = false } = {}) {
    if (!ctx?.workspaceId || !ctx?.roomId || !messageId || !key) return;
    for (let attempt = 0; attempt < (retry ? 2 : 1); attempt++) {
      try {
        await exec(kylonBin, [
          'workspace',
          'reaction',
          'remove',
          '--message',
          messageId,
          '--key',
          key,
          ...scopeArgs(ctx),
        ]);
        logger(`reaction remove ok (${key}) on ${messageId}`);
        return;
      } catch {
        if (attempt === 0 && retry) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    }
  }

  async function fetchContextMessages(ctx) {
    if (!ctx?.workspaceId || !ctx?.roomId) return { items: [], newestFirst: false };
    if (ctx.threadRootId) {
      // Fast tail-only REST fetch (only latest ~15 replies) so 600+ reply threads never dump megabytes
      if (exec === runKylon) {
        const tailReplies = await fetchThreadTailViaRest(ctx);
        if (tailReplies) {
          return { items: tailReplies, newestFirst: false };
        }
      }
      const out = await exec(kylonBin, [
        'workspace',
        'thread',
        'get',
        '--root',
        ctx.threadRootId,
        '--json',
        ...scopeArgs(ctx),
      ]);
      const data = parseTrailingJson(out);
      const replies = data?.details?.replies || [];
      return { items: replies, newestFirst: false };
    }

    const out = await exec(kylonBin, [
      'workspace',
      'history',
      'recent',
      '--limit',
      '15',
      '--json',
      ...scopeArgs(ctx),
    ]);
    const data = parseTrailingJson(out);
    const messages = data?.details?.messages || [];
    return { items: messages, newestFirst: true };
  }

  async function resolveTriggerMessageId(ctx, expectedText = '') {
    if (ctx?.triggerMessageId) return ctx.triggerMessageId;
    if (!ctx?.workspaceId || !ctx?.roomId) return null;
    // Card click interactions have no new human chat bubble — do not react onto an older message!
    if (/^\s*UI card summary:/i.test(String(expectedText || ''))) return null;
    try {
      const { items, newestFirst } = await fetchContextMessages(ctx);
      const ordered = newestFirst ? items : [...items].reverse();
      const eligible = ordered.filter((m) => {
        if (!m || !m.id) return false;
        if (m.senderType === 'human') return true;
        if (allowNonHuman && m.senderType === 'agent' && (!selfAgentId || m.senderUserId !== selfAgentId)) {
          return true;
        }
        return false;
      });

      const needle = stripLeadingMentions(expectedText, stripMentions).trim();
      if (needle) {
        const exact = eligible.find((m) => {
          const clean = stripLeadingMentions(m.content || '', stripMentions).trim();
          return clean === needle || clean.includes(needle.slice(0, 40));
        });
        if (exact?.id) {
          logger(`resolved triggerMessageId by content=${exact.id}`);
          return exact.id;
        }
      }

      if (eligible[0]?.id) {
        logger(`resolved triggerMessageId fallback=${eligible[0].id}`);
        return eligible[0].id;
      }
    } catch (err) {
      logger(`resolveTriggerMessageId failed: ${err.message}`);
    }
    return null;
  }

  return {
    icons: mergedIcons,

    async ensureTriggerId(ctx, expectedText = '') {
      if (!ctx) return ctx;
      if (ctx.triggerMessageId) return ctx;
      const resolved = await resolveTriggerMessageId(ctx, expectedText);
      return resolved ? { ...ctx, triggerMessageId: resolved } : ctx;
    },

    async markQueued(ctx, expectedText = '') {
      const resolvedCtx = await this.ensureTriggerId(ctx, expectedText);
      if (!resolvedCtx?.triggerMessageId) return resolvedCtx;
      await addReaction(resolvedCtx, resolvedCtx.triggerMessageId, mergedIcons.queued);
      return resolvedCtx;
    },

    async markInterrupting(ctx, expectedText = '') {
      const resolvedCtx = await this.ensureTriggerId(ctx, expectedText);
      if (!resolvedCtx?.triggerMessageId) return resolvedCtx;
      await removeReaction(resolvedCtx, resolvedCtx.triggerMessageId, mergedIcons.queued);
      await addReaction(resolvedCtx, resolvedCtx.triggerMessageId, mergedIcons.interrupting);
      return resolvedCtx;
    },

    async markWorking(ctx, expectedText = '') {
      const resolvedCtx = await this.ensureTriggerId(ctx, expectedText);
      if (!resolvedCtx?.triggerMessageId) {
        logger('markWorking skipped: no triggerMessageId');
        return resolvedCtx;
      }
      await Promise.all([
        removeReaction(resolvedCtx, resolvedCtx.triggerMessageId, mergedIcons.queued),
        removeReaction(resolvedCtx, resolvedCtx.triggerMessageId, mergedIcons.interrupting),
      ]);
      await addReaction(resolvedCtx, resolvedCtx.triggerMessageId, mergedIcons.working);
      return resolvedCtx;
    },

    async markDone(ctx) {
      if (!ctx?.triggerMessageId) return;
      await Promise.all([
        removeReaction(ctx, ctx.triggerMessageId, mergedIcons.working, { retry: true }),
        removeReaction(ctx, ctx.triggerMessageId, mergedIcons.queued),
        removeReaction(ctx, ctx.triggerMessageId, mergedIcons.interrupting),
      ]);
      await addReaction(ctx, ctx.triggerMessageId, mergedIcons.done);
    },

    async clearWorking(ctx) {
      if (!ctx?.triggerMessageId) return;
      await removeReaction(ctx, ctx.triggerMessageId, mergedIcons.working);
    },

    startActiveQueueWatcher(ctx, { onInterrupt } = {}) {
      if (!ctx?.workspaceId || !ctx?.roomId || !ctx?.triggerMessageId) {
        return { stop() {} };
      }

      let stopped = false;
      let interruptTriggered = false;
      const markedIds = new Set();
      let timer = null;

      async function tick() {
        if (stopped) return;
        let newer = [];
        try {
          const { items, newestFirst } = await fetchContextMessages(ctx);
          newer = findNewerHumanMessages({
            items,
            currentMessageId: ctx.triggerMessageId,
            newestFirst,
            allowNonHuman,
            selfAgentId,
          });
        } catch (err) {
          logger(`active queue check skipped: ${err.message}`);
        }
        if (stopped) return;

        for (const msg of newer) {
          if (markedIds.has(msg.id)) continue;
          markedIds.add(msg.id);

          const text = stripLeadingMentions(msg.content || '', stripMentions);
          const wantsInterrupt = /^!(stop|now)\b/i.test(text);

          if (wantsInterrupt) {
            await addReaction(ctx, msg.id, mergedIcons.interrupting);
            if (!interruptTriggered && typeof onInterrupt === 'function') {
              interruptTriggered = true;
              await onInterrupt({ messageId: msg.id, content: text });
            }
          } else {
            await addReaction(ctx, msg.id, mergedIcons.queued);
          }
        }

        if (!stopped) {
          timer = setTimeout(tick, pollIntervalMs);
        }
      }

      timer = setTimeout(tick, pollIntervalMs);

      return {
        stop() {
          stopped = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
        },
      };
    },
  };
}
