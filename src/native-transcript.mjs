import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readClaudeTurnReplyWithMeta, readClaudeTurnsSinceWatermark } from './claude-transcript.mjs';
import { hashText } from './watermark-store.mjs';
import {
  detectProviderFromInfo,
  extractAgySessionId,
  extractAgyInitialPrompt,
} from './context-handoff.mjs';

const DEFAULT_AGY_BRAIN_ROOT = join(homedir(), '.gemini', 'antigravity-cli', 'brain');
const DEFAULT_CODEX_SESSIONS_ROOT = join(homedir(), '.codex', 'sessions');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TAIL_WINDOWS = [512 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024, 16 * 1024 * 1024];

function normalizeForMatch(text) {
  return String(text || '')
    .replace(/\r/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isPeerHcPrompt(text) {
  return /^<hc\s+from=/i.test(String(text || '').trim());
}

export function cleanAgyUserContent(raw) {
  let s = String(raw || '').trim();
  const reqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) {
    s = reqMatch[1].trim();
  }
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
  return s;
}

function isCodexBoilerplateUserText(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (s.startsWith('# AGENTS.md instructions for ')) return true;
  if (s.startsWith('<environment_context>')) return true;
  if (s.startsWith('<permissions instructions>')) return true;
  return false;
}

function extractCodexSessionId(info) {
  const lists = [info?.foreground?.argv, info?.argv].filter(Array.isArray);
  for (const argv of lists) {
    for (let i = 0; i < argv.length - 1; i++) {
      const flag = String(argv[i] || '');
      if (flag === '--resume' || flag === '-r' || flag === 'resume') {
        const val = String(argv[i + 1] || '').trim();
        if (UUID_RE.test(val)) return val;
      }
      const eq = flag.match(/^--resume=([0-9a-f-]{36})$/i);
      if (eq && UUID_RE.test(eq[1])) return eq[1];
    }
  }
  return null;
}

async function readHeadBytes(filePath, maxBytes) {
  const fh = await open(filePath, 'r');
  try {
    const st = await fh.stat();
    if (st.size === 0) return '';
    const toRead = Math.min(st.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

async function readTailBytes(filePath, maxBytes) {
  const fh = await open(filePath, 'r');
  try {
    const st = await fh.stat();
    if (st.size === 0) return { text: '', truncated: false, size: 0 };
    const toRead = Math.min(st.size, maxBytes);
    const offset = st.size - toRead;
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, offset);
    const raw = buf.subarray(0, bytesRead).toString('utf8');
    const text = offset > 0 ? raw.slice(raw.indexOf('\n') + 1) : raw;
    return { text, truncated: offset > 0, size: st.size };
  } finally {
    await fh.close();
  }
}

function matchesSentText(candidateText, sentCompact) {
  if (!sentCompact) return false;
  const uCompact = normalizeForMatch(candidateText);
  if (!uCompact) return false;
  if (uCompact === sentCompact) return true;
  if (sentCompact.length >= 8) {
    const sentPrefix = sentCompact.slice(0, Math.min(48, sentCompact.length));
    const uPrefix = uCompact.slice(0, Math.min(48, uCompact.length));
    if (uCompact.includes(sentPrefix)) return true;
    if (uPrefix.length >= 8 && sentCompact.includes(uPrefix)) return true;
  }
  return false;
}

/**
 * Prefer sibling `transcript_full.jsonl` over compact `transcript.jsonl` (which truncates
 * long replies via `truncated_fields`).
 */
export async function preferFullAgyTranscriptPath(transcriptPath) {
  const fp = String(transcriptPath || '').trim();
  if (!fp) return null;
  if (fp.endsWith('transcript.jsonl')) {
    const fullPath = fp.replace(/transcript\.jsonl$/, 'transcript_full.jsonl');
    try {
      const st = await stat(fullPath);
      if (st.isFile()) return fullPath;
    } catch {
      // Fall back to compact transcript.jsonl
    }
  }
  try {
    const st = await stat(fp);
    if (st.isFile()) return fp;
  } catch {
    return null;
  }
  return null;
}

function parseAgyRecords(tailText) {
  const lines = String(tailText || '').split('\n');
  const records = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    // Fast-skip giant non-reply records (e.g. huge GENERIC tool outputs or base64 blobs)
    if (
      trimmed.length > 524288 &&
      !trimmed.includes('"PLANNER_RESPONSE"') &&
      !trimmed.includes('"USER_INPUT"') &&
      !trimmed.includes('"SYSTEM_MESSAGE"')
    ) {
      continue;
    }
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Skip partial/malformed lines at tail slice boundary
    }
  }
  return records;
}

function collectAgyReplySlice(records, startIdx, endIdx, { minTimestampMs = 0, requireSettled = false } = {}) {
  const finalParts = [];
  const allParts = [];
  let latestTimestampMs = 0;
  let lastMeaningfulKind = null; // 'final_prose' | 'tool_activity'

  for (let i = startIdx; i < endIdx; i++) {
    const rec = records[i];
    const ts = rec?.created_at ? Date.parse(rec.created_at) : 0;
    const tsMs = Number.isFinite(ts) ? ts : 0;
    if (tsMs > latestTimestampMs) latestTimestampMs = tsMs;

    if (rec?.type === 'GENERIC') {
      lastMeaningfulKind = 'tool_activity';
      continue;
    }
    if (rec?.type !== 'PLANNER_RESPONSE') continue;

    const hasToolCalls = Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0;
    const text = typeof rec.content === 'string' ? rec.content.trim() : '';

    if (hasToolCalls) {
      lastMeaningfulKind = 'tool_activity';
    } else if (text) {
      lastMeaningfulKind = 'final_prose';
    }

    if (!text) continue;
    if (minTimestampMs > 0 && tsMs > 0 && tsMs < minTimestampMs) continue;

    if (allParts[allParts.length - 1] !== text) {
      allParts.push(text);
    }
    if (!hasToolCalls && finalParts[finalParts.length - 1] !== text) {
      finalParts.push(text);
    }
  }

  const settled = lastMeaningfulKind === 'final_prose';
  if (requireSettled && !settled) {
    return { reply: '', latestTimestampMs, settled: false };
  }

  // Prefer final prose blocks (no tool_calls) over brief pre-tool narrations when available
  const chosen = finalParts.length > 0 ? finalParts : allParts;
  return {
    reply: chosen.join('\n\n').trim(),
    latestTimestampMs,
    settled,
  };
}

/**
 * Pure parser for an Antigravity CLI `transcript_full.jsonl` / `transcript.jsonl` tail.
 * - With `sentText`: locates the matching `USER_INPUT` and returns the clean Markdown
 *   `PLANNER_RESPONSE` prose produced for that turn (including any subagent `SYSTEM_MESSAGE`
 *   follow-up before the next distinct `USER_INPUT`).
 * - Without `sentText` (`!last` / async wakeup): locates the latest completed/non-empty
 *   `PLANNER_RESPONSE` turn (whether triggered by `USER_INPUT` or `SYSTEM_MESSAGE`).
 */
export function parseAgyTranscriptTail(
  tailText,
  {
    sentText = '',
    minTimestampMs = 0,
    requireSettled = false,
    allowTimestampFallback = true,
  } = {}
) {
  const records = parseAgyRecords(tailText);
  if (records.length === 0) {
    return { foundUserTurn: false, reply: '', latestTimestampMs: 0, settled: false };
  }

  const sentCompact = normalizeForMatch(sentText);

  if (sentCompact) {
    let userIdx = -1;
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i]?.type !== 'USER_INPUT') continue;
      const uText = cleanAgyUserContent(records[i].content);
      if (matchesSentText(uText, sentCompact)) {
        userIdx = i;
        break;
      }
    }

    if (userIdx === -1 && allowTimestampFallback && minTimestampMs > 0) {
      // When the original prompt wasn't a peer `<hc from=...>` message, prefer the earliest
      // non-peer USER_INPUT >= minTimestampMs so a later peer sync never hijacks the human turn.
      if (!isPeerHcPrompt(sentText)) {
        for (let i = 0; i < records.length; i++) {
          if (records[i]?.type !== 'USER_INPUT') continue;
          const ts = records[i]?.created_at ? Date.parse(records[i].created_at) : 0;
          if (!Number.isFinite(ts) || ts < minTimestampMs) continue;
          const uText = cleanAgyUserContent(records[i].content);
          if (!isPeerHcPrompt(uText)) {
            userIdx = i;
            break;
          }
        }
      }
      if (userIdx === -1) {
        for (let i = records.length - 1; i >= 0; i--) {
          if (records[i]?.type !== 'USER_INPUT') continue;
          const ts = records[i]?.created_at ? Date.parse(records[i].created_at) : 0;
          if (Number.isFinite(ts) && ts >= minTimestampMs) {
            userIdx = i;
            break;
          }
        }
      }
    }

    if (userIdx === -1) {
      return { foundUserTurn: false, reply: '', latestTimestampMs: 0, settled: false };
    }

    // Stop before a subsequent distinct USER_INPUT once we have already seen prose for this turn
    // (prevents a later peer `<hc from="...">` message from bleeding into the user's turn reply).
    let endIdx = records.length;
    let sawProse = false;
    for (let i = userIdx + 1; i < records.length; i++) {
      const rec = records[i];
      if (rec?.type === 'PLANNER_RESPONSE' && typeof rec.content === 'string' && rec.content.trim()) {
        sawProse = true;
      } else if (rec?.type === 'USER_INPUT' && sawProse) {
        endIdx = i;
        break;
      }
    }

    const { reply, latestTimestampMs, settled } = collectAgyReplySlice(records, userIdx + 1, endIdx, {
      minTimestampMs,
      requireSettled,
    });
    return { foundUserTurn: true, reply, latestTimestampMs, settled };
  }

  // No `sentText` (`!last` / async wakeup): find the latest turn that has non-empty PLANNER_RESPONSE prose
  let lastProseIdx = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i];
    if (rec?.type !== 'PLANNER_RESPONSE') continue;
    const text = typeof rec.content === 'string' ? rec.content.trim() : '';
    if (!text) continue;
    const ts = rec?.created_at ? Date.parse(rec.created_at) : 0;
    if (minTimestampMs > 0 && Number.isFinite(ts) && ts > 0 && ts < minTimestampMs) continue;
    lastProseIdx = i;
    break;
  }

  if (lastProseIdx === -1) {
    return { foundUserTurn: false, reply: '', latestTimestampMs: 0, settled: false };
  }

  // Walk back to nearest turn boundary (USER_INPUT or SYSTEM_MESSAGE)
  let boundaryIdx = -1;
  for (let i = lastProseIdx - 1; i >= 0; i--) {
    const t = records[i]?.type;
    if (t === 'USER_INPUT' || t === 'SYSTEM_MESSAGE') {
      boundaryIdx = i;
      break;
    }
  }

  // End slice at the next turn boundary after `lastProseIdx` (e.g. a newly queued USER_INPUT still in flight)
  let endIdx = records.length;
  for (let i = lastProseIdx + 1; i < records.length; i++) {
    const t = records[i]?.type;
    if (t === 'USER_INPUT' || t === 'SYSTEM_MESSAGE') {
      endIdx = i;
      break;
    }
  }

  const { reply, latestTimestampMs, settled } = collectAgyReplySlice(records, boundaryIdx + 1, endIdx, {
    minTimestampMs,
    requireSettled,
  });
  return {
    foundUserTurn: true,
    reply,
    latestTimestampMs,
    settled,
  };
}

/**
 * Resolve the native Antigravity transcript path for a live session, always preferring
 * `transcript_full.jsonl` and guarding strictly against cross-session mismatch when
 * multiple `agy` sessions share the same repository.
 */
export async function resolveAgyTranscriptPathForTurn(
  info,
  {
    sentText = '',
    brainRoot = DEFAULT_AGY_BRAIN_ROOT,
    knownTranscriptPath = '',
  } = {}
) {
  // 0. Explicit `--resume` / `--conversation` / `-r` UUID (100% authoritative)
  const explicitId = extractAgySessionId(info);
  if (explicitId) {
    const logsDir = join(brainRoot, explicitId, '.system_generated', 'logs');
    const preferred = await preferFullAgyTranscriptPath(join(logsDir, 'transcript.jsonl'));
    if (preferred) return preferred;
  }

  // 1. Cached `knownTranscriptPath` (e.g. from watermarkStore for the same `created_ms`).
  //    If `sentText` is supplied, verify the cached file contains it (handles `/clear` mid-session).
  if (knownTranscriptPath) {
    const resolvedKnown = await preferFullAgyTranscriptPath(knownTranscriptPath);
    if (resolvedKnown) {
      if (!sentText) return resolvedKnown;
      try {
        for (const verifyBytes of [512 * 1024, 2 * 1024 * 1024]) {
          const { text, truncated } = await readTailBytes(resolvedKnown, verifyBytes);
          const parsed = parseAgyTranscriptTail(text, {
            sentText,
            allowTimestampFallback: false,
          });
          if (parsed.foundUserTurn) return resolvedKnown;
          if (!truncated) break;
        }
      } catch {
        // Fall through to live scan
      }
    }
  }

  // 2. Scored scan of recent brain conversation dirs
  let dirs;
  try {
    dirs = await readdir(brainRoot);
  } catch {
    return null;
  }

  const candidates = [];
  for (const name of dirs) {
    if (!UUID_RE.test(name)) continue;
    const logsDir = join(brainRoot, name, '.system_generated', 'logs');
    const fullFp = join(logsDir, 'transcript_full.jsonl');
    const compactFp = join(logsDir, 'transcript.jsonl');
    try {
      const st = await stat(fullFp);
      if (st.isFile()) {
        candidates.push({ fp: fullFp, mtimeMs: st.mtimeMs });
        continue;
      }
    } catch {
      // Try compact
    }
    try {
      const st = await stat(compactFp);
      if (st.isFile()) {
        candidates.push({ fp: compactFp, mtimeMs: st.mtimeMs });
      }
    } catch {
      // Ignore dirs without transcripts
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const top = candidates.slice(0, 40);
  if (top.length === 0) return null;

  const initialPrompt = extractAgyInitialPrompt(info);
  const initialNeedle = initialPrompt ? initialPrompt.slice(0, Math.min(48, initialPrompt.length)) : '';
  const statusMsg = String(info?.status?.msg || '').trim();
  const statusNeedle = statusMsg.length >= 8 ? statusMsg.slice(0, 40) : '';
  const cwd = String(info?.foreground?.cwd || info?.cwd || '').trim();
  const statusMs = typeof info?.status_ms === 'number' ? info.status_ms : 0;
  const createdMs = typeof info?.created_ms === 'number' ? info.created_ms : 0;

  let best = null;
  for (const cand of top) {
    let score = 0;
    let matchedSent = false;
    try {
      const head = await readHeadBytes(cand.fp, 16 * 1024);
      const firstLine = head.split('\n')[0] || '';
      let firstRec = null;
      try {
        firstRec = JSON.parse(firstLine);
      } catch {
        firstRec = null;
      }

      // Guard against false-matching an unrelated older conversation:
      // for a fresh session without `--resume`, line 0 must be created at or after terminal launch.
      if (createdMs > 0 && firstRec?.created_at) {
        const line0Ms = Date.parse(firstRec.created_at);
        if (Number.isFinite(line0Ms) && line0Ms < createdMs - 60_000) {
          continue;
        }
      }

      const firstUserText = firstRec?.type === 'USER_INPUT' ? cleanAgyUserContent(firstRec.content) : '';
      if (initialNeedle && firstUserText && firstUserText.includes(initialNeedle)) {
        score += 120;
      }
      if (cwd && firstUserText && firstUserText.includes(cwd)) {
        score += 25;
      }

      let tailText = '';
      if (sentText || statusNeedle) {
        const tailRead = await readTailBytes(cand.fp, sentText ? 256 * 1024 : 64 * 1024);
        tailText = tailRead.text;
      }

      if (sentText && tailText) {
        const parsed = parseAgyTranscriptTail(tailText, {
          sentText,
          allowTimestampFallback: false,
        });
        if (parsed.foundUserTurn) {
          score += 200;
          matchedSent = true;
        }
      }

      if (statusNeedle && tailText && tailText.includes(statusNeedle)) {
        score += 80;
      }

      if (statusMs > 0) {
        const diff = Math.abs(cand.mtimeMs - statusMs);
        if (diff <= 5_000) score += 35;
        else if (diff <= 30_000) score += 20;
        else if (diff <= 120_000) score += 10;
      }
    } catch {
      continue;
    }

    if (
      score > 0 &&
      (!best ||
        score > best.score ||
        (score === best.score && Number(matchedSent) > Number(best.matchedSent)) ||
        (score === best.score && cand.mtimeMs > best.mtimeMs))
    ) {
      best = { fp: cand.fp, score, mtimeMs: cand.mtimeMs, matchedSent };
    }
  }

  return best && best.score >= 55 ? best.fp : null;
}

export async function readAgyTurnReplyWithMeta(
  info,
  {
    sentText = '',
    minTimestampMs = 0,
    requireSettled = false,
    brainRoot = DEFAULT_AGY_BRAIN_ROOT,
    knownTranscriptPath = '',
    flushRetryMs = 150,
  } = {}
) {
  if (detectProviderFromInfo(info) !== 'agy') {
    return { provider: detectProviderFromInfo(info), reply: '', transcriptPath: null, settled: false, foundUserTurn: false };
  }

  const readOnce = async () => {
    const transcriptPath = await resolveAgyTranscriptPathForTurn(info, {
      sentText,
      brainRoot,
      knownTranscriptPath,
    });
    if (!transcriptPath) {
      return { provider: 'agy', reply: '', transcriptPath: null, settled: false, foundUserTurn: false };
    }
    let lastTailText = '';
    for (const windowBytes of TAIL_WINDOWS) {
      try {
        const { text, truncated } = await readTailBytes(transcriptPath, windowBytes);
        lastTailText = text;
        const parsed = parseAgyTranscriptTail(text, {
          sentText,
          minTimestampMs,
          requireSettled,
          // Never trigger timestamp fallback on a truncated tail window before expanding to larger windows:
          // a tool-heavy turn (>512 KiB) followed by a peer `<hc from>` message would otherwise match the
          // peer turn and abort expansion, skipping the real reply.
          allowTimestampFallback: !sentText,
        });
        if (parsed.foundUserTurn) {
          return {
            provider: 'agy',
            reply: parsed.reply,
            transcriptPath,
            settled: parsed.settled,
            foundUserTurn: true,
            latestTimestampMs: Number(parsed.latestTimestampMs) || 0,
          };
        }
        if (!truncated) break;
      } catch {
        return { provider: 'agy', reply: '', transcriptPath, settled: false, foundUserTurn: false, latestTimestampMs: 0 };
      }
    }
    if (sentText && minTimestampMs > 0 && lastTailText) {
      const fallback = parseAgyTranscriptTail(lastTailText, {
        sentText,
        minTimestampMs,
        requireSettled,
        allowTimestampFallback: true,
      });
      if (fallback.foundUserTurn) {
        return {
          provider: 'agy',
          reply: fallback.reply,
          transcriptPath,
          settled: fallback.settled,
          foundUserTurn: true,
          latestTimestampMs: Number(fallback.latestTimestampMs) || 0,
        };
      }
    }
    return { provider: 'agy', reply: '', transcriptPath, settled: false, foundUserTurn: false, latestTimestampMs: 0 };
  };

  let res = await readOnce();
  // If a turn JUST transitioned to `done` (<2s ago) and the log hasn't flushed its last line yet, retry once briefly.
  if (
    !res.reply &&
    flushRetryMs > 0 &&
    info?.status?.state === 'done' &&
    typeof info?.status_ms === 'number' &&
    Math.abs(Date.now() - info.status_ms) < 2000
  ) {
    await new Promise((r) => setTimeout(r, flushRetryMs));
    res = await readOnce();
  }
  return res;
}

export async function readAgyTurnReply(info, options = {}) {
  const res = await readAgyTurnReplyWithMeta(info, options);
  return res.reply || '';
}

function extractCodexContentText(content, allowedTypes) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (!item || typeof item.text !== 'string') continue;
    if (allowedTypes && !allowedTypes.has(item.type)) continue;
    const t = item.text.trim();
    if (t) parts.push(t);
  }
  return parts.join('\n').trim();
}

function parseCodexRecords(tailText) {
  const lines = String(tailText || '').split('\n');
  const records = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    if (
      trimmed.length > 524288 &&
      !trimmed.includes('"assistant"') &&
      !trimmed.includes('"user_message"') &&
      !trimmed.includes('"agent_message"') &&
      !trimmed.includes('"task_complete"')
    ) {
      continue;
    }
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed partial lines
    }
  }
  return records;
}

function getCodexUserText(rec) {
  if (rec?.type === 'event_msg' && rec.payload?.type === 'user_message') {
    const t = String(rec.payload.message || '').trim();
    return isCodexBoilerplateUserText(t) ? '' : t;
  }
  if (rec?.type === 'response_item' && rec.payload?.type === 'message' && rec.payload?.role === 'user') {
    const t = extractCodexContentText(rec.payload.content, new Set(['input_text', 'text']));
    return isCodexBoilerplateUserText(t) ? '' : t;
  }
  return '';
}

function collectCodexReplySlice(records, startIdx, endIdx, { minTimestampMs = 0, requireSettled = false } = {}) {
  const finalAnswers = [];
  const unphasedAnswers = [];
  const commentaryParts = [];
  let taskCompleteMsg = '';
  let latestTimestampMs = 0;
  let sawTaskComplete = false;
  let lastMeaningfulKind = null; // 'final_prose' | 'tool_activity'

  for (let i = startIdx; i < endIdx; i++) {
    const rec = records[i];
    const ts = rec?.timestamp ? Date.parse(rec.timestamp) : 0;
    const tsMs = Number.isFinite(ts) ? ts : 0;
    if (tsMs > latestTimestampMs) latestTimestampMs = tsMs;
    if (minTimestampMs > 0 && tsMs > 0 && tsMs < minTimestampMs) continue;

    if (rec?.type === 'event_msg' && rec.payload?.type === 'task_complete') {
      sawTaskComplete = true;
      lastMeaningfulKind = 'final_prose';
      const msg = String(rec.payload.last_agent_message || '').trim();
      if (msg) taskCompleteMsg = msg;
      continue;
    }

    if (rec?.type === 'event_msg' && rec.payload?.type === 'agent_message') {
      const msg = String(rec.payload.message || '').trim();
      if (msg && unphasedAnswers[unphasedAnswers.length - 1] !== msg) {
        unphasedAnswers.push(msg);
        lastMeaningfulKind = 'final_prose';
      }
      continue;
    }

    if (rec?.type === 'response_item') {
      const ptype = rec.payload?.type;
      if (ptype === 'function_call' || ptype === 'custom_tool_call' || ptype === 'custom_tool_call_output' || ptype === 'function_call_output') {
        lastMeaningfulKind = 'tool_activity';
        continue;
      }
      if (ptype === 'message' && rec.payload?.role === 'assistant') {
        const text = extractCodexContentText(rec.payload.content, new Set(['output_text', 'text']));
        if (!text) continue;
        const phase = String(rec.payload.phase || '').toLowerCase();
        if (phase === 'final_answer') {
          if (finalAnswers[finalAnswers.length - 1] !== text) finalAnswers.push(text);
          lastMeaningfulKind = 'final_prose';
        } else if (phase === 'commentary') {
          if (commentaryParts[commentaryParts.length - 1] !== text) commentaryParts.push(text);
          lastMeaningfulKind = 'tool_activity';
        } else {
          if (unphasedAnswers[unphasedAnswers.length - 1] !== text) unphasedAnswers.push(text);
          lastMeaningfulKind = 'final_prose';
        }
      }
    }
  }

  const settled = sawTaskComplete || lastMeaningfulKind === 'final_prose';
  if (requireSettled && !settled) {
    return { reply: '', latestTimestampMs, settled: false };
  }

  let reply = '';
  if (finalAnswers.length > 0) {
    reply = finalAnswers.join('\n\n').trim();
  } else if (taskCompleteMsg) {
    reply = taskCompleteMsg;
  } else if (unphasedAnswers.length > 0) {
    reply = unphasedAnswers.join('\n\n').trim();
  } else if (!requireSettled && commentaryParts.length > 0) {
    reply = commentaryParts.join('\n\n').trim();
  }

  return { reply, latestTimestampMs, settled };
}

/**
 * Pure parser for Codex CLI `rollout-*.jsonl` tails.
 */
export function parseCodexTranscriptTail(
  tailText,
  {
    sentText = '',
    minTimestampMs = 0,
    requireSettled = false,
    allowTimestampFallback = true,
  } = {}
) {
  const records = parseCodexRecords(tailText);
  if (records.length === 0) {
    return { foundUserTurn: false, reply: '', latestTimestampMs: 0, settled: false };
  }

  const sentCompact = normalizeForMatch(sentText);

  if (sentCompact) {
    let userIdx = -1;
    for (let i = records.length - 1; i >= 0; i--) {
      const uText = getCodexUserText(records[i]);
      if (uText && matchesSentText(uText, sentCompact)) {
        userIdx = i;
        break;
      }
    }

    if (userIdx === -1 && allowTimestampFallback && minTimestampMs > 0) {
      if (!isPeerHcPrompt(sentText)) {
        for (let i = 0; i < records.length; i++) {
          const uText = getCodexUserText(records[i]);
          if (!uText || isPeerHcPrompt(uText)) continue;
          const ts = records[i]?.timestamp ? Date.parse(records[i].timestamp) : 0;
          if (Number.isFinite(ts) && ts >= minTimestampMs) {
            userIdx = i;
            break;
          }
        }
      }
      if (userIdx === -1) {
        for (let i = records.length - 1; i >= 0; i--) {
          const uText = getCodexUserText(records[i]);
          if (!uText) continue;
          const ts = records[i]?.timestamp ? Date.parse(records[i].timestamp) : 0;
          if (Number.isFinite(ts) && ts >= minTimestampMs) {
            userIdx = i;
            break;
          }
        }
      }
    }

    if (userIdx === -1) {
      return { foundUserTurn: false, reply: '', latestTimestampMs: 0, settled: false };
    }

    // Skip paired duplicate user record immediately following (e.g. response_item + event_msg for same prompt)
    let sliceStart = userIdx + 1;
    while (sliceStart < records.length) {
      const nextU = getCodexUserText(records[sliceStart]);
      if (nextU && matchesSentText(nextU, sentCompact)) {
        sliceStart++;
      } else {
        break;
      }
    }

    // Stop before a subsequent distinct user turn once assistant prose has been seen
    // (prevents a later peer `<hc from="...">` turn from bleeding into the user's reply).
    let endIdx = records.length;
    let sawProse = false;
    for (let i = sliceStart; i < records.length; i++) {
      const rec = records[i];
      if (
        (rec?.type === 'event_msg' && (rec.payload?.type === 'task_complete' || rec.payload?.type === 'agent_message')) ||
        (rec?.type === 'response_item' &&
          rec.payload?.type === 'message' &&
          rec.payload?.role === 'assistant' &&
          Boolean(extractCodexContentText(rec.payload.content, new Set(['output_text', 'text']))))
      ) {
        sawProse = true;
      } else if (sawProse) {
        const nextU = getCodexUserText(rec);
        if (nextU && !matchesSentText(nextU, sentCompact)) {
          endIdx = i;
          break;
        }
      }
    }

    const { reply, latestTimestampMs, settled } = collectCodexReplySlice(records, sliceStart, endIdx, {
      minTimestampMs,
      requireSettled,
    });
    return { foundUserTurn: true, reply, latestTimestampMs, settled };
  }

  // No `sentText`: find latest user message boundary that has assistant output after it
  for (let i = records.length - 1; i >= 0; i--) {
    if (!getCodexUserText(records[i])) continue;
    const { reply, latestTimestampMs, settled } = collectCodexReplySlice(records, i + 1, records.length, {
      minTimestampMs,
      requireSettled,
    });
    if (reply) {
      return { foundUserTurn: true, reply, latestTimestampMs, settled };
    }
  }

  // Fallback when user message scrolled out of tail window
  const { reply, latestTimestampMs, settled } = collectCodexReplySlice(records, 0, records.length, {
    minTimestampMs,
    requireSettled,
  });
  return { foundUserTurn: Boolean(reply), reply, latestTimestampMs, settled };
}

export async function resolveCodexTranscriptPathForTurn(
  info,
  {
    sentText = '',
    sessionsRoot = DEFAULT_CODEX_SESSIONS_ROOT,
    knownTranscriptPath = '',
  } = {}
) {
  const cwd = String(info?.foreground?.cwd || info?.cwd || '').trim();
  const explicitId = extractCodexSessionId(info);
  const createdMs = typeof info?.created_ms === 'number' ? info.created_ms : 0;
  const statusMs = typeof info?.status_ms === 'number' ? info.status_ms : 0;

  if (knownTranscriptPath) {
    try {
      const st = await stat(knownTranscriptPath);
      if (st.isFile()) {
        if (!sentText) return knownTranscriptPath;
        for (const verifyBytes of [512 * 1024, 2 * 1024 * 1024]) {
          const { text, truncated } = await readTailBytes(knownTranscriptPath, verifyBytes);
          const parsed = parseCodexTranscriptTail(text, { sentText, allowTimestampFallback: false });
          if (parsed.foundUserTurn) return knownTranscriptPath;
          if (!truncated) break;
        }
      }
    } catch {
      // Fall through to scan
    }
  }

  const files = [];
  async function walk(dir, depth) {
    if (depth > 4) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try {
          const st = await stat(full);
          files.push({ fp: full, name: ent.name, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
      if (files.length >= 60) return;
    }
  }
  await walk(sessionsRoot, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (explicitId) {
    const direct = files.find((f) => f.name.includes(explicitId));
    if (direct) return direct.fp;
  }

  if (!cwd) return null;

  let best = null;
  for (const f of files.slice(0, 30)) {
    let score = 0;
    try {
      const head = await readHeadBytes(f.fp, 8192);
      const firstLine = head.split('\n')[0] || '';
      const meta = JSON.parse(firstLine);
      if (meta?.type !== 'session_meta' || meta?.payload?.cwd !== cwd) continue;

      if (!explicitId && createdMs > 0 && meta.payload?.timestamp) {
        const metaMs = Date.parse(meta.payload.timestamp);
        if (Number.isFinite(metaMs) && metaMs < createdMs - 60_000) {
          continue;
        }
      }

      score += 40;
      if (sentText) {
        const { text } = await readTailBytes(f.fp, 256 * 1024);
        const parsed = parseCodexTranscriptTail(text, { sentText, allowTimestampFallback: false });
        if (parsed.foundUserTurn) score += 200;
      }
      if (statusMs > 0) {
        const diff = Math.abs(f.mtimeMs - statusMs);
        if (diff <= 5_000) score += 35;
        else if (diff <= 30_000) score += 20;
        else if (diff <= 120_000) score += 10;
      }
    } catch {
      continue;
    }

    if (score > 0 && (!best || score > best.score || (score === best.score && f.mtimeMs > best.mtimeMs))) {
      best = { fp: f.fp, score, mtimeMs: f.mtimeMs };
    }
  }

  // Require strong confirmation when multiple sessions could share the same cwd
  return best && best.score >= 60 ? best.fp : null;
}

export async function readCodexTurnReplyWithMeta(
  info,
  {
    sentText = '',
    minTimestampMs = 0,
    requireSettled = false,
    sessionsRoot = DEFAULT_CODEX_SESSIONS_ROOT,
    knownTranscriptPath = '',
    flushRetryMs = 150,
  } = {}
) {
  if (detectProviderFromInfo(info) !== 'codex') {
    return { provider: detectProviderFromInfo(info), reply: '', transcriptPath: null, settled: false };
  }

  const readOnce = async () => {
    const transcriptPath = await resolveCodexTranscriptPathForTurn(info, {
      sentText,
      sessionsRoot,
      knownTranscriptPath,
    });
    if (!transcriptPath) {
      return { provider: 'codex', reply: '', transcriptPath: null, settled: false, foundUserTurn: false };
    }
    let lastTailText = '';
    for (const windowBytes of TAIL_WINDOWS) {
      try {
        const { text, truncated } = await readTailBytes(transcriptPath, windowBytes);
        lastTailText = text;
        const parsed = parseCodexTranscriptTail(text, {
          sentText,
          minTimestampMs,
          requireSettled,
          allowTimestampFallback: !sentText,
        });
        if (parsed.foundUserTurn) {
          return {
            provider: 'codex',
            reply: parsed.reply,
            transcriptPath,
            settled: parsed.settled,
            foundUserTurn: true,
            latestTimestampMs: Number(parsed.latestTimestampMs) || 0,
          };
        }
        if (!truncated) break;
      } catch {
        return { provider: 'codex', reply: '', transcriptPath, settled: false, foundUserTurn: false, latestTimestampMs: 0 };
      }
    }
    if (sentText && minTimestampMs > 0 && lastTailText) {
      const fallback = parseCodexTranscriptTail(lastTailText, {
        sentText,
        minTimestampMs,
        requireSettled,
        allowTimestampFallback: true,
      });
      if (fallback.foundUserTurn) {
        return {
          provider: 'codex',
          reply: fallback.reply,
          transcriptPath,
          settled: fallback.settled,
          foundUserTurn: true,
          latestTimestampMs: Number(fallback.latestTimestampMs) || 0,
        };
      }
    }
    return { provider: 'codex', reply: '', transcriptPath, settled: false, foundUserTurn: false, latestTimestampMs: 0 };
  };

  let res = await readOnce();
  if (
    !res.reply &&
    flushRetryMs > 0 &&
    info?.status?.state === 'done' &&
    typeof info?.status_ms === 'number' &&
    Math.abs(Date.now() - info.status_ms) < 2000
  ) {
    await new Promise((r) => setTimeout(r, flushRetryMs));
    res = await readOnce();
  }
  return res;
}

export async function readCodexTurnReply(info, options = {}) {
  const res = await readCodexTurnReplyWithMeta(info, options);
  return res.reply || '';
}

/**
 * Unified provider-isolated native transcript reader.
 * Dispatches cleanly to Claude Code, Antigravity, or Codex local JSONL transcripts so callers
 * get exact, untruncated, chrome-free Markdown. Returns `{ reply: '' }` for unknown/unsupported
 * CLIs or when a transcript cannot be unambiguously matched so callers fall back to `hc read`.
 */
export async function readNativeTurnReplyWithMeta(info, options = {}) {
  const provider = detectProviderFromInfo(info);

  if (provider === 'claude') {
    return readClaudeTurnReplyWithMeta(info, {
      sentText: options.sentText || '',
      minTimestampMs: options.minTimestampMs || 0,
      requireSettled: Boolean(options.requireSettled),
      ...(options.claudeProjectsRoot ? { projectsRoot: options.claudeProjectsRoot } : {}),
      ...(options.claudeSessionsRoot ? { sessionsRoot: options.claudeSessionsRoot } : {}),
    }).catch(() => ({
      provider: 'claude',
      reply: '',
      transcriptPath: null,
      settled: false,
      foundUserTurn: false,
      latestTimestampMs: 0,
    }));
  }

  if (provider === 'agy') {
    return readAgyTurnReplyWithMeta(info, {
      sentText: options.sentText || '',
      minTimestampMs: options.minTimestampMs || 0,
      requireSettled: Boolean(options.requireSettled),
      ...(options.agyBrainRoot ? { brainRoot: options.agyBrainRoot } : {}),
      knownTranscriptPath: options.knownTranscriptPath || '',
      ...(typeof options.flushRetryMs === 'number' ? { flushRetryMs: options.flushRetryMs } : {}),
    });
  }

  if (provider === 'codex') {
    return readCodexTurnReplyWithMeta(info, {
      sentText: options.sentText || '',
      minTimestampMs: options.minTimestampMs || 0,
      requireSettled: Boolean(options.requireSettled),
      ...(options.codexSessionsRoot ? { sessionsRoot: options.codexSessionsRoot } : {}),
      knownTranscriptPath: options.knownTranscriptPath || '',
      ...(typeof options.flushRetryMs === 'number' ? { flushRetryMs: options.flushRetryMs } : {}),
    });
  }

  return { provider, reply: '', transcriptPath: null, settled: false, foundUserTurn: false };
}

export function selectTurnsAfterWatermark(
  turns,
  { afterReply = '', afterReplyHash = '', afterTimestampMs = 0, maxCatchupTurns = 5 } = {}
) {
  const list = Array.isArray(turns) ? turns.filter((t) => t?.reply) : [];
  if (list.length === 0) return { turns: [], anchorMatched: false };

  const cleanAfter = String(afterReply || '').trim();
  const cleanHash = String(afterReplyHash || '').trim();
  if (cleanAfter || cleanHash) {
    for (let i = list.length - 1; i >= 0; i--) {
      const r = String(list[i].reply || '').trim();
      if (
        (cleanHash && hashText(r) === cleanHash) ||
        (cleanAfter && (r === cleanAfter || r.endsWith(cleanAfter)))
      ) {
        const pending = list.slice(i + 1);
        return {
          turns: pending.length > maxCatchupTurns ? pending.slice(-maxCatchupTurns) : pending,
          anchorMatched: true,
        };
      }
    }
  }

  if (afterTimestampMs > 0) {
    const newer = list.filter((t) => Number(t.latestTimestampMs) > afterTimestampMs + 1000);
    if (newer.length > 0) {
      return {
        turns: newer.length > maxCatchupTurns ? newer.slice(-maxCatchupTurns) : newer,
        anchorMatched: false,
      };
    }
  }

  return { turns: [list[list.length - 1]], anchorMatched: false };
}

/**
 * Extract all completed (or settled when `requireSettled=true`) Antigravity turn replies in
 * chronological order from a transcript tail so back-to-back unsolicited turns are never skipped.
 */
export function parseAgySettledTurnsTail(tailText, { requireSettled = false } = {}) {
  const records = parseAgyRecords(tailText);
  if (records.length === 0) return { turns: [], trailingUnsettled: false };

  const boundaries = [];
  for (let i = 0; i < records.length; i++) {
    const t = records[i]?.type;
    if (t === 'USER_INPUT' || t === 'SYSTEM_MESSAGE') {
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
    const collected = collectAgyReplySlice(records, start, end, {
      requireSettled: requireSettled && isLast,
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

export function parseCodexSettledTurnsTail(tailText, { requireSettled = false } = {}) {
  const records = parseCodexRecords(tailText);
  if (records.length === 0) return { turns: [], trailingUnsettled: false };

  const boundaries = [];
  let prevUserCompact = '';
  for (let i = 0; i < records.length; i++) {
    const uText = getCodexUserText(records[i]);
    if (!uText) continue;
    const compact = normalizeForMatch(uText);
    // Merge paired duplicate user record immediately following (response_item + event_msg)
    if (boundaries.length > 0 && i === boundaries[boundaries.length - 1] + 1 && compact === prevUserCompact) {
      boundaries[boundaries.length - 1] = i;
      continue;
    }
    boundaries.push(i);
    prevUserCompact = compact;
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
    const collected = collectCodexReplySlice(records, start, end, {
      requireSettled: requireSettled && isLast,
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

/**
 * Return all undelivered native turn replies after the given watermark across Antigravity,
 * Codex, and Claude Code so rapid back-to-back async wakeups are delivered in order without drops.
 */
export async function readNativeTurnsSinceWatermark(
  info,
  {
    afterReply = '',
    afterReplyHash = '',
    afterTimestampMs = 0,
    requireSettled = false,
    knownTranscriptPath = '',
    maxCatchupTurns = 5,
    agyBrainRoot,
    codexSessionsRoot,
    claudeProjectsRoot,
    claudeSessionsRoot,
  } = {}
) {
  const provider = detectProviderFromInfo(info);

  if (provider === 'claude') {
    return readClaudeTurnsSinceWatermark(info, {
      afterReply,
      afterReplyHash,
      afterTimestampMs,
      requireSettled,
      maxCatchupTurns,
      ...(claudeProjectsRoot ? { projectsRoot: claudeProjectsRoot } : {}),
      ...(claudeSessionsRoot ? { sessionsRoot: claudeSessionsRoot } : {}),
    }).catch(() => ({
      provider: 'claude',
      turns: [],
      transcriptPath: null,
      trailingUnsettled: false,
      anchorMatched: false,
    }));
  }

  if (provider !== 'agy' && provider !== 'codex') {
    return { provider, turns: [], transcriptPath: null, trailingUnsettled: false, anchorMatched: false };
  }

  const transcriptPath =
    provider === 'agy'
      ? await resolveAgyTranscriptPathForTurn(info, {
          ...(agyBrainRoot ? { brainRoot: agyBrainRoot } : {}),
          knownTranscriptPath,
        })
      : await resolveCodexTranscriptPathForTurn(info, {
          ...(codexSessionsRoot ? { sessionsRoot: codexSessionsRoot } : {}),
          knownTranscriptPath,
        });
  if (!transcriptPath) {
    return { provider, turns: [], transcriptPath: null, trailingUnsettled: false, anchorMatched: false };
  }

  const parser = provider === 'agy' ? parseAgySettledTurnsTail : parseCodexSettledTurnsTail;
  let lastResult = { turns: [], trailingUnsettled: false, anchorMatched: false };
  for (const windowBytes of [512 * 1024, 2 * 1024 * 1024]) {
    try {
      const { text, truncated } = await readTailBytes(transcriptPath, windowBytes);
      const parsed = parser(text, { requireSettled });
      const selected = selectTurnsAfterWatermark(parsed.turns, {
        afterReply,
        afterReplyHash,
        afterTimestampMs,
        maxCatchupTurns,
      });
      lastResult = {
        turns: selected.turns,
        trailingUnsettled: parsed.trailingUnsettled,
        anchorMatched: selected.anchorMatched,
      };
      if (selected.anchorMatched || !truncated || (!afterReply && !afterReplyHash)) {
        break;
      }
    } catch {
      break;
    }
  }

  return {
    provider,
    transcriptPath,
    turns: lastResult.turns,
    trailingUnsettled: lastResult.trailingUnsettled,
    anchorMatched: lastResult.anchorMatched,
  };
}

export async function readNativeTurnReply(info, options = {}) {
  const res = await readNativeTurnReplyWithMeta(info, options);
  return res.reply || '';
}
