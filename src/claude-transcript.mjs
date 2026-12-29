import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hashText } from './watermark-store.mjs';

const DEFAULT_CLAUDE_PROJECTS_ROOT = join(homedir(), '.claude', 'projects');
const DEFAULT_CLAUDE_SESSIONS_ROOT = join(homedir(), '.claude', 'sessions');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True when an `hc get` info object represents a Claude Code session.
 */
export function isClaudeCodeSession(info) {
  if (!info || typeof info !== 'object') return false;
  if (info.status?.app === 'claude-code' || info.agent === 'claude-code') {
    return true;
  }
  const argvs = [
    ...(Array.isArray(info.argv) ? info.argv : []),
    ...(Array.isArray(info.foreground?.argv) ? info.foreground.argv : []),
  ];
  return argvs.some((a) => typeof a === 'string' && /(?:^|\/)claude$/i.test(a));
}

/**
 * Claude Code stores project transcripts under `~/.claude/projects/<encoded-cwd>/`,
 * replacing `/` and `.` (any non-alphanumeric/hyphen char) with `-`.
 */
export function encodeClaudeProjectDir(cwd) {
  const s = String(cwd || '').trim();
  if (!s) return '';
  return s.replace(/[^A-Za-z0-9-]/g, '-');
}

/**
 * Extract an explicit session UUID from Claude Code CLI arguments (`--resume` / `--session-id`).
 */
export function extractClaudeSessionId(info) {
  const lists = [info?.foreground?.argv, info?.argv].filter(Array.isArray);
  for (const argv of lists) {
    for (let i = 0; i < argv.length - 1; i++) {
      const flag = String(argv[i] || '');
      if (flag === '--resume' || flag === '--session-id' || flag === '-r') {
        const val = String(argv[i + 1] || '').trim();
        if (UUID_RE.test(val)) return val;
      }
      const eqMatch = flag.match(/^--(?:resume|session-id)=([0-9a-f-]{36})$/i);
      if (eqMatch && UUID_RE.test(eqMatch[1])) return eqMatch[1];
    }
  }
  return null;
}

/**
 * Read up to `maxBytes` from the end of a file without loading multi-hundred-MB JSONL files.
 */
async function readTailBytes(filePath, maxBytes) {
  const fh = await open(filePath, 'r');
  try {
    const st = await fh.stat();
    const size = st.size;
    if (size === 0) return { text: '', truncated: false };
    const toRead = Math.min(size, maxBytes);
    const offset = size - toRead;
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, offset);
    const raw = buf.subarray(0, bytesRead).toString('utf8');
    // If we started mid-line, drop the first incomplete line
    const text = offset > 0 ? raw.slice(raw.indexOf('\n') + 1) : raw;
    return { text, truncated: offset > 0 };
  } finally {
    await fh.close();
  }
}

function extractUserRecordText(record) {
  if (!record || record.isMeta) return '';
  // When a human sends a message while Claude Code is mid-turn, Claude Code logs it as a
  // `queued_command` attachment rather than a standalone `type: "user"` message.
  if (
    record.type === 'attachment' &&
    record.attachment?.type === 'queued_command' &&
    typeof record.attachment.prompt === 'string'
  ) {
    return record.attachment.prompt.trim();
  }
  if (record.type !== 'user') return '';
  const content = record.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const texts = [];
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        texts.push(block.text.trim());
      }
    }
    return texts.join('\n').trim();
  }
  return '';
}

function extractAssistantRecordText(record) {
  if (!record || record.type !== 'assistant') return '';
  const content = record.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const texts = [];
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        texts.push(block.text.trim());
      }
    }
    return texts.join('\n\n').trim();
  }
  return '';
}

function normalizeForMatch(text) {
  return String(text || '').replace(/\s+/g, '');
}

function collectClaudeAssistantReplies(
  records,
  startIdx,
  { minTimestampMs = 0, requireSettled = false, latestOnly = false, endIdx = records.length } = {}
) {
  const order = [];
  const byKey = new Map();
  let latestTimestampMs = 0;

  for (let i = startIdx; i < endIdx; i++) {
    const rec = records[i];
    const ts = rec?.timestamp ? Date.parse(rec.timestamp) : 0;
    if (Number.isFinite(ts) && ts > latestTimestampMs) {
      latestTimestampMs = ts;
    }
    if (!rec || rec.type !== 'assistant' || rec.isApiErrorMessage) continue;
    if (minTimestampMs > 0 && Number.isFinite(ts) && ts > 0 && ts < minTimestampMs) {
      continue;
    }
    const key = rec.message?.id || `idx_${i}`;
    let entry = byKey.get(key);
    if (!entry) {
      entry = { text: '', isToolUse: false, ts: 0 };
      byKey.set(key, entry);
      order.push(key);
    }
    if (Number.isFinite(ts) && ts > entry.ts) {
      entry.ts = ts;
    }
    if (rec.message?.stop_reason === 'tool_use') {
      entry.isToolUse = true;
    }
    const content = rec.message?.content;
    if (Array.isArray(content) && content.some((b) => b?.type === 'tool_use')) {
      entry.isToolUse = true;
    }
    const text = extractAssistantRecordText(rec);
    if (text) {
      entry.text = text;
    }
  }

  const finalEntries = [];
  const allEntries = [];
  for (const key of order) {
    const entry = byKey.get(key);
    if (!entry?.text) continue;
    allEntries.push(entry);
    if (!entry.isToolUse) {
      finalEntries.push(entry);
    }
  }

  const settled = finalEntries.length > 0;
  if (requireSettled && !settled) {
    return { reply: '', latestTimestampMs, settled: false };
  }

  // Prefer genuine final assistant messages (`stop_reason !== 'tool_use'` and no `tool_use` blocks)
  // so Claude Code's mid-tool self-narration never leaks ahead of the actual reply.
  const chosen = settled ? finalEntries : allEntries;
  if (latestOnly) {
    const last = chosen[chosen.length - 1];
    return {
      reply: last ? last.text.trim() : '',
      latestTimestampMs: last?.ts || latestTimestampMs,
      settled,
    };
  }
  return {
    reply: chosen.map((e) => e.text).join('\n\n').trim(),
    latestTimestampMs,
    settled,
  };
}

/**
 * Parse a Claude Code JSONL tail string and extract the assistant prose for the target turn.
 * Skips JSON.parse on giant base64 image `tool_result` lines so scanning multi-MB tails stays <10ms.
 */
export function parseClaudeTranscriptTail(
  tailText,
  { sentText = '', minTimestampMs = 0, requireSettled = false, allowTimestampFallback = true } = {}
) {
  const lines = String(tailText || '').split('\n');
  const records = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    // Fast skip for huge base64 image tool_result/attachment lines (>128 KiB) that never hold human/assistant prose
    if (
      trimmed.length > 131072 &&
      !trimmed.includes('"type":"assistant"') &&
      !trimmed.includes('"queued_command"')
    ) {
      continue;
    }
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed partial lines
    }
  }
  if (records.length === 0) return { foundUserTurn: false, reply: '', latestTimestampMs: 0 };

  const sentCompact = normalizeForMatch(sentText);

  // Locate the anchor human user message
  let userIdx = -1;
  if (sentCompact) {
    const prefix = sentCompact.slice(0, Math.min(32, sentCompact.length));
    for (let i = records.length - 1; i >= 0; i--) {
      const userText = extractUserRecordText(records[i]);
      if (!userText) continue;
      const uCompact = normalizeForMatch(userText);
      if (
        uCompact === sentCompact ||
        (prefix.length >= 8 && (uCompact.startsWith(prefix) || sentCompact.startsWith(uCompact.slice(0, Math.min(32, uCompact.length)))))
      ) {
        userIdx = i;
        break;
      }
    }
  }

  // Fallback for `!last` or async wakeups without `sentText`: pick the latest real human user message
  if (userIdx === -1 && !sentCompact) {
    for (let i = records.length - 1; i >= 0; i--) {
      const userText = extractUserRecordText(records[i]);
      if (userText) {
        userIdx = i;
        break;
      }
    }
  }

  // Fallback when many base64 screenshots pushed the `user` record beyond the tail window:
  // 1. If `minTimestampMs > 0` (live turn), collect all assistant text emitted since `minTimestampMs`.
  // 2. Otherwise (e.g. `!last`), collect the latest assistant text record (verifying `last-prompt` matches if `sentCompact` given).
  if (userIdx === -1) {
    if (sentCompact && !allowTimestampFallback) {
      return { foundUserTurn: false, reply: '', latestTimestampMs: 0, settled: false };
    }
    if (minTimestampMs > 0) {
      const collected = collectClaudeAssistantReplies(records, 0, {
        minTimestampMs,
        requireSettled,
      });
      if (collected.reply) {
        return {
          foundUserTurn: true,
          reply: collected.reply,
          latestTimestampMs: collected.latestTimestampMs,
          settled: collected.settled,
        };
      }
    }

    // Check if tail has a matching `last-prompt` (or no `sentText` constraint) and take the final assistant prose
    let lastPromptOk = !sentCompact;
    if (sentCompact) {
      const prefix = sentCompact.slice(0, Math.min(24, sentCompact.length));
      for (let i = records.length - 1; i >= 0; i--) {
        if (records[i]?.type === 'last-prompt' && typeof records[i].lastPrompt === 'string') {
          const lpCompact = normalizeForMatch(records[i].lastPrompt);
          if (lpCompact === sentCompact || (prefix.length >= 8 && lpCompact.startsWith(prefix))) {
            lastPromptOk = true;
          }
          break;
        }
      }
    }

    if (lastPromptOk) {
      const collected = collectClaudeAssistantReplies(records, 0, {
        requireSettled,
        latestOnly: true,
      });
      if (collected.reply) {
        return {
          foundUserTurn: true,
          reply: collected.reply,
          latestTimestampMs: collected.latestTimestampMs,
          settled: collected.settled,
        };
      }
    }

    return { foundUserTurn: false, reply: '', latestTimestampMs: 0, settled: false };
  }

  // Stop before a subsequent distinct user turn once assistant prose has been seen
  // (prevents a later peer `<hc from="...">` turn from bleeding into the user's reply).
  let endIdx = records.length;
  if (sentCompact) {
    const prefix = sentCompact.slice(0, Math.min(32, sentCompact.length));
    let sawProse = false;
    for (let i = userIdx + 1; i < records.length; i++) {
      const rec = records[i];
      if (rec?.type === 'assistant' && !rec.isApiErrorMessage && Boolean(extractAssistantRecordText(rec))) {
        sawProse = true;
      } else if (sawProse) {
        const nextU = extractUserRecordText(rec);
        if (nextU) {
          const nextCompact = normalizeForMatch(nextU);
          const sameAsSent =
            nextCompact === sentCompact ||
            (prefix.length >= 8 &&
              (nextCompact.startsWith(prefix) || sentCompact.startsWith(nextCompact.slice(0, Math.min(32, nextCompact.length)))));
          if (!sameAsSent) {
            endIdx = i;
            break;
          }
        }
      }
    }
  }

  // Collect assistant text messages after `userIdx`, preferring final non-tool-use prose
  const collected = collectClaudeAssistantReplies(records, userIdx + 1, {
    minTimestampMs,
    requireSettled,
    endIdx,
  });
  return {
    foundUserTurn: true,
    reply: collected.reply,
    latestTimestampMs: collected.latestTimestampMs,
    settled: collected.settled,
  };
}

/**
 * Read the live active session UUID for a running Claude Code PID from
 * `~/.claude/sessions/<pid>.json`. When a session is forked, branched, or copied
 * across accounts in-place (`Copy to <account> and continue`), this file reflects
 * the real active `sessionId` even though `hc`'s launch `argv` still shows the old `--resume` UUID.
 */
export async function readLiveClaudePidSessionId(
  info,
  { sessionsRoot = DEFAULT_CLAUDE_SESSIONS_ROOT } = {}
) {
  const pidCandidates = [info?.foreground?.pid, info?.pid]
    .map((v) => Number(v))
    .filter((n) => Number.isInteger(n) && n > 1);
  const seen = new Set();
  for (const pid of pidCandidates) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    try {
      const raw = await readFile(join(sessionsRoot, `${pid}.json`), 'utf8');
      const data = JSON.parse(raw);
      if (data?.pid && Number(data.pid) !== pid) continue;
      const sid = String(data?.sessionId || '').trim();
      if (UUID_RE.test(sid)) return sid;
    } catch {
      // Missing or unreadable PID metadata — fall through
    }
  }
  return null;
}

/**
 * Resolve the active JSONL transcript file for a Claude Code session.
 */
export async function resolveClaudeTranscriptPath(
  info,
  {
    sentText = '',
    projectsRoot = DEFAULT_CLAUDE_PROJECTS_ROOT,
    sessionsRoot = DEFAULT_CLAUDE_SESSIONS_ROOT,
  } = {}
) {
  const cwd = info?.cwd || info?.foreground?.cwd || '';
  const encoded = encodeClaudeProjectDir(cwd);
  if (!encoded) return null;
  const projectDir = join(projectsRoot, encoded);

  // 0. Live PID session metadata (`~/.claude/sessions/<pid>.json`) — authoritative when a
  //    running session was copied/forked/branched/cleared after launch so `argv --resume` is stale.
  const livePidSessionId = await readLiveClaudePidSessionId(info, { sessionsRoot });
  if (livePidSessionId) {
    const livePath = join(projectDir, `${livePidSessionId}.jsonl`);
    try {
      const st = await stat(livePath);
      if (st.isFile()) return livePath;
    } catch {
      // Fall through to argv UUID / mtime scan
    }
  }

  // 1. Direct UUID from `--resume` / `--session-id`
  const explicitId = extractClaudeSessionId(info);
  if (explicitId) {
    const directPath = join(projectDir, `${explicitId}.jsonl`);
    try {
      const st = await stat(directPath);
      if (st.isFile()) return directPath;
    } catch {
      // Fall through to mtime scan
    }
  }

  // 2. Scan recent JSONL files in the project directory (for freshly spawned sessions without `--resume`)
  let entries;
  try {
    entries = await readdir(projectDir);
  } catch {
    return null;
  }

  const candidates = [];
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue;
    const fp = join(projectDir, name);
    try {
      const st = await stat(fp);
      if (st.isFile()) candidates.push({ fp, mtimeMs: st.mtimeMs });
    } catch {
      // Ignore vanished files
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const top = candidates.slice(0, 6);
  if (top.length === 0) return null;

  const targetName = String(info?.name || '').trim();
  for (const c of top) {
    try {
      const { text } = await readTailBytes(c.fp, 256 * 1024);
      if (sentText) {
        const parsed = parseClaudeTranscriptTail(text, { sentText });
        if (parsed.foundUserTurn) return c.fp;
      } else if (targetName && text.includes(`"${targetName}"`)) {
        return c.fp;
      }
    } catch {
      // Ignore unreadable files
    }
  }

  // Last resort: if status_ms is fresh and matches the newest transcript's mtime closely
  if (typeof info?.status_ms === 'number' && Math.abs(top[0].mtimeMs - info.status_ms) <= 15_000) {
    return top[0].fp;
  }
  return null;
}

/**
 * Read the complete, unwrapped, sidebar-free reply and turn metadata for a Claude Code
 * session directly from its local JSONL transcript.
 */
export async function readClaudeTurnReplyWithMeta(
  info,
  {
    sentText = '',
    minTimestampMs = 0,
    requireSettled = false,
    projectsRoot = DEFAULT_CLAUDE_PROJECTS_ROOT,
    sessionsRoot = DEFAULT_CLAUDE_SESSIONS_ROOT,
  } = {}
) {
  if (!isClaudeCodeSession(info)) {
    return { provider: 'claude', reply: '', transcriptPath: null, settled: false, foundUserTurn: false, latestTimestampMs: 0 };
  }
  const transcriptPath = await resolveClaudeTranscriptPath(info, {
    sentText,
    projectsRoot,
    sessionsRoot,
  });
  if (!transcriptPath) {
    return { provider: 'claude', reply: '', transcriptPath: null, settled: false, foundUserTurn: false, latestTimestampMs: 0 };
  }

  // Try 512 KiB tail first (fast <3ms); expand up to 16 MiB when a turn reads large files/screenshots.
  // Defer fallback matching until after expansion so a later peer `<hc from>` turn never short-circuits expansion.
  let lastTailText = '';
  for (const windowBytes of [512 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024, 16 * 1024 * 1024]) {
    try {
      const { text, truncated } = await readTailBytes(transcriptPath, windowBytes);
      lastTailText = text;
      const parsed = parseClaudeTranscriptTail(text, {
        sentText,
        minTimestampMs,
        requireSettled,
        allowTimestampFallback: !sentText,
      });
      if (parsed.foundUserTurn) {
        return {
          provider: 'claude',
          reply: parsed.reply || '',
          transcriptPath,
          settled: Boolean(parsed.settled),
          foundUserTurn: true,
          latestTimestampMs: Number(parsed.latestTimestampMs) || 0,
        };
      }
      if (!truncated) break;
    } catch {
      return { provider: 'claude', reply: '', transcriptPath, settled: false, foundUserTurn: false, latestTimestampMs: 0 };
    }
  }
  if (sentText && lastTailText) {
    const fallback = parseClaudeTranscriptTail(lastTailText, {
      sentText,
      minTimestampMs,
      requireSettled,
      allowTimestampFallback: true,
    });
    if (fallback.foundUserTurn) {
      return {
        provider: 'claude',
        reply: fallback.reply || '',
        transcriptPath,
        settled: Boolean(fallback.settled),
        foundUserTurn: true,
        latestTimestampMs: Number(fallback.latestTimestampMs) || 0,
      };
    }
  }
  return { provider: 'claude', reply: '', transcriptPath, settled: false, foundUserTurn: false, latestTimestampMs: 0 };
}

export function parseClaudeSettledTurnsTail(tailText, { requireSettled = false } = {}) {
  const lines = String(tailText || '').split('\n');
  const records = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    if (
      trimmed.length > 131072 &&
      !trimmed.includes('"type":"assistant"') &&
      !trimmed.includes('"queued_command"')
    ) {
      continue;
    }
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed partial lines
    }
  }
  if (records.length === 0) return { turns: [], trailingUnsettled: false };

  const boundaries = [];
  for (let i = 0; i < records.length; i++) {
    if (extractUserRecordText(records[i])) {
      boundaries.push(i);
    }
  }

  const slices = [];
  if (boundaries.length === 0) {
    slices.push([0, records.length]);
  } else {
    if (boundaries[0] > 0) slices.push([0, boundaries[0]]);
    for (let b = 0; b < boundaries.length; b++) {
      const start = boundaries[b] + 1;
      const end = b + 1 < boundaries.length ? boundaries[b + 1] : records.length;
      if (start < end) slices.push([start, end]);
    }
  }

  const turns = [];
  let trailingUnsettled = false;
  for (let s = 0; s < slices.length; s++) {
    const [start, end] = slices[s];
    const isLast = s === slices.length - 1;
    const collected = collectClaudeAssistantReplies(records, start, {
      requireSettled: requireSettled && isLast,
      endIdx: end,
    });
    if (isLast && requireSettled && !collected.settled) {
      trailingUnsettled = true;
    }
    if (collected.reply) {
      turns.push(collected);
    }
  }
  return { turns, trailingUnsettled };
}

export async function readClaudeTurnsSinceWatermark(
  info,
  {
    afterReply = '',
    afterReplyHash = '',
    afterTimestampMs = 0,
    requireSettled = false,
    maxCatchupTurns = 5,
    projectsRoot = DEFAULT_CLAUDE_PROJECTS_ROOT,
    sessionsRoot = DEFAULT_CLAUDE_SESSIONS_ROOT,
  } = {}
) {
  if (!isClaudeCodeSession(info)) {
    return { provider: 'claude', turns: [], transcriptPath: null, trailingUnsettled: false, anchorMatched: false };
  }
  const transcriptPath = await resolveClaudeTranscriptPath(info, {
    projectsRoot,
    sessionsRoot,
  });
  if (!transcriptPath) {
    return { provider: 'claude', turns: [], transcriptPath: null, trailingUnsettled: false, anchorMatched: false };
  }

  const cleanAfter = String(afterReply || '').trim();
  const cleanHash = String(afterReplyHash || '').trim();
  let lastResult = { turns: [], trailingUnsettled: false, anchorMatched: false };
  for (const windowBytes of [512 * 1024, 2 * 1024 * 1024]) {
    try {
      const { text, truncated } = await readTailBytes(transcriptPath, windowBytes);
      const parsed = parseClaudeSettledTurnsTail(text, { requireSettled });
      const list = parsed.turns.filter((t) => t?.reply);
      let anchorIdx = -1;
      if (cleanAfter || cleanHash) {
        for (let i = list.length - 1; i >= 0; i--) {
          const r = String(list[i].reply || '').trim();
          if (
            (cleanHash && hashText(r) === cleanHash) ||
            (cleanAfter && (r === cleanAfter || r.endsWith(cleanAfter)))
          ) {
            anchorIdx = i;
            break;
          }
        }
      }
      let selectedTurns = [];
      const anchorMatched = anchorIdx !== -1;
      if (anchorMatched) {
        const pending = list.slice(anchorIdx + 1);
        selectedTurns = pending.length > maxCatchupTurns ? pending.slice(-maxCatchupTurns) : pending;
      } else if (afterTimestampMs > 0) {
        const newer = list.filter((t) => Number(t.latestTimestampMs) > afterTimestampMs + 1000);
        selectedTurns = newer.length > 0 ? newer.slice(-maxCatchupTurns) : list.slice(-1);
      } else {
        selectedTurns = list.slice(-1);
      }
      lastResult = {
        turns: selectedTurns,
        trailingUnsettled: parsed.trailingUnsettled,
        anchorMatched,
      };
      if (anchorMatched || !truncated || (!cleanAfter && !cleanHash)) {
        break;
      }
    } catch {
      break;
    }
  }

  return {
    provider: 'claude',
    transcriptPath,
    turns: lastResult.turns,
    trailingUnsettled: lastResult.trailingUnsettled,
    anchorMatched: lastResult.anchorMatched,
  };
}

/**
 * Read the complete, unwrapped, sidebar-free reply for a Claude Code session directly
 * from its local JSONL transcript. Returns empty string if unavailable so callers fall back
 * cleanly to `hc read`.
 */
export async function readClaudeTurnReply(info, options = {}) {
  const res = await readClaudeTurnReplyWithMeta(info, options);
  return res.reply || '';
}
