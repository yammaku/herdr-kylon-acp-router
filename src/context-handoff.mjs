import { execFile } from 'node:child_process';
import { open, readdir, readFile, stat, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isClaudeCodeSession,
  resolveClaudeTranscriptPath,
  encodeClaudeProjectDir,
} from './claude-transcript.mjs';
import { isForegroundPromptIdle, hasActiveForegroundSpinner } from './reply-extractor.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_HANDOFF_DIR = process.env.HERDR_DATA_DIR
  ? resolve(process.env.HERDR_DATA_DIR, '.handoffs')
  : resolve(__dirname, '../.handoffs');

const DEFAULT_AGY_BRAIN_ROOT = join(homedir(), '.gemini', 'antigravity-cli', 'brain');
const DEFAULT_CODEX_SESSIONS_ROOT = join(homedir(), '.codex', 'sessions');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeFileSegment(s) {
  return String(s || 'session').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
}

/**
 * Infer canonical provider key ('claude' | 'agy' | 'codex' | 'unknown') from `hc get` info.
 */
export function detectProviderFromInfo(info) {
  if (!info || typeof info !== 'object') return 'unknown';
  if (isClaudeCodeSession(info)) return 'claude';
  const app = String(info.status?.app || info.agent || '').toLowerCase();
  if (app === 'antigravity' || app === 'agy' || app === 'gemini') return 'agy';
  if (app === 'codex' || app === 'openai-codex') return 'codex';

  const argvs = [
    ...(Array.isArray(info.argv) ? info.argv : []),
    ...(Array.isArray(info.foreground?.argv) ? info.foreground.argv : []),
  ];
  if (argvs.some((a) => typeof a === 'string' && /(?:^|\/)agy$/i.test(a))) return 'agy';
  if (argvs.some((a) => typeof a === 'string' && /(?:^|\/)codex$/i.test(a))) return 'codex';
  return 'unknown';
}

export function extractAgySessionId(info) {
  const lists = [info?.foreground?.argv, info?.argv].filter(Array.isArray);
  for (const argv of lists) {
    for (let i = 0; i < argv.length - 1; i++) {
      const flag = String(argv[i] || '');
      if (flag === '--resume' || flag === '--conversation' || flag === '-r') {
        const val = String(argv[i + 1] || '').trim();
        if (UUID_RE.test(val)) return val;
      }
      const eq = flag.match(/^--(?:resume|conversation)=([0-9a-f-]{36})$/i);
      if (eq && UUID_RE.test(eq[1])) return eq[1];
    }
  }
  return null;
}

export function extractAgyInitialPrompt(info) {
  const lists = [info?.foreground?.argv, info?.argv].filter(Array.isArray);
  for (const argv of lists) {
    for (let i = 0; i < argv.length - 1; i++) {
      const flag = String(argv[i] || '');
      if (flag === '-i' || flag === '--prompt-interactive') {
        const val = String(argv[i + 1] || '').trim();
        if (val) return val;
      }
    }
  }
  return '';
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

/**
 * Resolve the native Antigravity CLI transcript.jsonl path for an `hc get` info object.
 */
export async function resolveAgyTranscriptPath(
  info,
  { brainRoot = DEFAULT_AGY_BRAIN_ROOT } = {}
) {
  // 1. Explicit `--resume` / `--conversation` UUID
  const explicitId = extractAgySessionId(info);
  if (explicitId) {
    const direct = join(brainRoot, explicitId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = await stat(direct);
      if (st.isFile()) return direct;
    } catch {
      // Fall through to scan
    }
  }

  // 2. Scan recent brain conversation dirs
  let dirs;
  try {
    dirs = await readdir(brainRoot);
  } catch {
    return null;
  }

  const candidates = [];
  for (const name of dirs) {
    if (!UUID_RE.test(name)) continue;
    const fp = join(brainRoot, name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = await stat(fp);
      if (st.isFile()) candidates.push({ fp, mtimeMs: st.mtimeMs });
    } catch {
      // Ignore dirs without transcript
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
    try {
      const head = await readHeadBytes(cand.fp, 16 * 1024);
      const firstLine = head.split('\n')[0] || '';
      let firstRec = null;
      try {
        firstRec = JSON.parse(firstLine);
      } catch {
        firstRec = null;
      }

      // Guard against false-matching an unrelated older conversation (e.g., another running agent):
      // For a fresh session without `--resume`, line 0 must have been created at or after terminal launch.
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
      if (statusNeedle) {
        const { text: tail } = await readTailBytes(cand.fp, 64 * 1024);
        if (tail.includes(statusNeedle)) {
          score += 80;
        }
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
    if (score > 0 && (!best || score > best.score || (score === best.score && cand.mtimeMs > best.mtimeMs))) {
      best = { fp: cand.fp, score, mtimeMs: cand.mtimeMs };
    }
  }

  return best && best.score >= 55 ? best.fp : null;
}

/**
 * Resolve the newest matching Codex CLI rollout JSONL file for a session's cwd.
 */
export async function resolveCodexTranscriptPath(
  info,
  { sessionsRoot = DEFAULT_CODEX_SESSIONS_ROOT } = {}
) {
  const cwd = String(info?.foreground?.cwd || info?.cwd || '').trim();
  if (!cwd) return null;

  const files = [];
  async function walk(dir, depth) {
    if (depth > 4) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Sort descending so newest YYYY/MM/DD comes first
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try {
          const st = await stat(full);
          files.push({ fp: full, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
      if (files.length >= 60) return;
    }
  }
  await walk(sessionsRoot, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const f of files.slice(0, 30)) {
    try {
      const head = await readHeadBytes(f.fp, 8192);
      const firstLine = head.split('\n')[0] || '';
      const meta = JSON.parse(firstLine);
      if (meta?.type === 'session_meta' && meta?.payload?.cwd === cwd) {
        return f.fp;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Resolve the native CLI transcript path for Claude Code, Antigravity, or Codex.
 */
export async function resolveNativeTranscript(info, options = {}) {
  const provider = detectProviderFromInfo(info);
  if (options.knownTranscriptPath) {
    try {
      const st = await stat(options.knownTranscriptPath);
      if (st.isFile()) return { provider, transcriptPath: options.knownTranscriptPath };
    } catch {
      // Fall through to live lookup
    }
  }

  if (provider === 'claude') {
    let fp = await resolveClaudeTranscriptPath(info, {
      projectsRoot: options.claudeProjectsRoot,
    });
    // Additional fallback for fresh isolated project dirs with a single recent jsonl
    if (!fp) {
      const cwd = info?.cwd || info?.foreground?.cwd || '';
      const encoded = encodeClaudeProjectDir(cwd);
      const root = options.claudeProjectsRoot || join(homedir(), '.claude', 'projects');
      if (encoded) {
        try {
          const projectDir = join(root, encoded);
          const entries = (await readdir(projectDir)).filter((n) => n.endsWith('.jsonl'));
          if (entries.length === 1) {
            fp = join(projectDir, entries[0]);
          }
        } catch {
          // ignore
        }
      }
    }
    return { provider, transcriptPath: fp };
  }

  if (provider === 'agy') {
    const fp = await resolveAgyTranscriptPath(info, {
      brainRoot: options.agyBrainRoot,
    });
    return { provider, transcriptPath: fp };
  }

  if (provider === 'codex') {
    const fp = await resolveCodexTranscriptPath(info, {
      sessionsRoot: options.codexSessionsRoot,
    });
    return { provider, transcriptPath: fp };
  }

  return { provider, transcriptPath: null };
}

function stripSystemReminders(text) {
  return String(text || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .trim();
}

function summarizeToolCall(name, input) {
  const n = String(name || 'tool').trim();
  if (!input || typeof input !== 'object') return n;
  const pick =
    input.file_path ||
    input.path ||
    input.Path ||
    input.command ||
    input.CommandLine ||
    input.pattern ||
    input.query ||
    input.toolSummary ||
    '';
  const snippet = String(pick || '').replace(/\s+/g, ' ').trim();
  if (!snippet) return n;
  const short = snippet.length > 64 ? `${snippet.slice(0, 61)}...` : snippet;
  return `${n}(${short})`;
}

function cleanClaudeCompactSummary(raw) {
  let s = stripSystemReminders(raw);
  s = s.replace(
    /^This session is being continued from a previous conversation that ran out of context\.[^\n]*\n*/i,
    ''
  );
  return s.trim();
}

function extractClaudeUserText(rec) {
  if (!rec || rec.isMeta || rec.isCompactSummary) return '';
  if (
    rec.type === 'attachment' &&
    rec.attachment?.type === 'queued_command' &&
    typeof rec.attachment.prompt === 'string'
  ) {
    return stripSystemReminders(rec.attachment.prompt);
  }
  if (rec.type !== 'user') return '';
  const content = rec.message?.content;
  if (typeof content === 'string') return stripSystemReminders(content);
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        const cleaned = stripSystemReminders(block.text);
        if (cleaned) parts.push(cleaned);
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

function extractClaudeAssistantParts(rec) {
  if (!rec || rec.type !== 'assistant') return { text: '', tools: [] };
  const content = rec.message?.content;
  const texts = [];
  const tools = [];
  if (typeof content === 'string') {
    const t = content.trim();
    if (t) texts.push(t);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        texts.push(block.text.trim());
      } else if (block?.type === 'tool_use' && block.name) {
        tools.push(summarizeToolCall(block.name, block.input));
      }
    }
  }
  return { text: texts.join('\n\n').trim(), tools };
}

/**
 * Pure parser for Claude Code native JSONL transcripts.
 * Captures the latest `isCompactSummary` (when full mode) + clean post-compaction turns,
 * ignoring base64 images, thinking traces, raw tool outputs, and meta records.
 */
export function parseClaudeConversationText(
  tailText,
  { headText = '', sinceTimestampMs = 0 } = {}
) {
  const lines = String(tailText || '').split('\n');
  const records = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    if (
      trimmed.length > 131072 &&
      !trimmed.includes('"type":"assistant"') &&
      !trimmed.includes('"queued_command"') &&
      !trimmed.includes('"isCompactSummary"')
    ) {
      continue;
    }
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed partial lines
    }
  }

  let compactionSummary = '';
  let compactionTsMs = 0;
  let startIdx = 0;

  if (sinceTimestampMs <= 0) {
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i]?.isCompactSummary) {
        const c = records[i].message?.content;
        let raw = '';
        if (typeof c === 'string') raw = c;
        else if (Array.isArray(c)) {
          raw = c
            .filter((b) => b?.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('\n');
        }
        compactionSummary = cleanClaudeCompactSummary(raw);
        const ts = records[i].timestamp ? Date.parse(records[i].timestamp) : 0;
        compactionTsMs = Number.isFinite(ts) ? ts : 0;
        startIdx = i + 1;
        break;
      }
    }
  }

  // Extract clean opening user request from headText if no compactionSummary
  let openingRequest = '';
  if (!compactionSummary && sinceTimestampMs <= 0 && headText) {
    for (const line of String(headText).split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed[0] !== '{' || trimmed.length > 131072) continue;
      try {
        const rec = JSON.parse(trimmed);
        const u = extractClaudeUserText(rec);
        if (u) {
          openingRequest = u;
          break;
        }
      } catch {
        // ignore
      }
    }
  }

  const turns = [];
  let latestTurnTsMs = compactionTsMs;
  const seenAssistantMsgIds = new Map();

  for (let i = startIdx; i < records.length; i++) {
    const rec = records[i];
    const ts = rec?.timestamp ? Date.parse(rec.timestamp) : 0;
    const tsMs = Number.isFinite(ts) ? ts : 0;
    if (tsMs > latestTurnTsMs) latestTurnTsMs = tsMs;
    if (sinceTimestampMs > 0 && tsMs > 0 && tsMs <= sinceTimestampMs) continue;

    const uText = extractClaudeUserText(rec);
    if (uText) {
      turns.push({ role: 'user', text: uText, tools: [], tsMs });
      continue;
    }

    if (rec?.type === 'assistant') {
      const { text, tools } = extractClaudeAssistantParts(rec);
      if (!text && tools.length === 0) continue;
      const msgId = rec.message?.id || '';
      if (msgId && seenAssistantMsgIds.has(msgId)) {
        const prev = seenAssistantMsgIds.get(msgId);
        if (text) prev.text = text;
        for (const t of tools) {
          if (!prev.tools.includes(t)) prev.tools.push(t);
        }
        if (tsMs > prev.tsMs) prev.tsMs = tsMs;
        continue;
      }
      // Merge consecutive assistant turns (e.g., tool-use turn followed by final text turn)
      const last = turns[turns.length - 1];
      if (last && last.role === 'assistant') {
        if (text) last.text = last.text ? `${last.text}\n\n${text}` : text;
        for (const t of tools) {
          if (!last.tools.includes(t)) last.tools.push(t);
        }
        if (tsMs > last.tsMs) last.tsMs = tsMs;
        if (msgId) seenAssistantMsgIds.set(msgId, last);
      } else {
        const entry = { role: 'assistant', text, tools: [...tools], tsMs };
        turns.push(entry);
        if (msgId) seenAssistantMsgIds.set(msgId, entry);
      }
    }
  }

  const cleanedTurns = turns.filter((t) => t.text || t.tools.length > 0);
  return {
    compactionSummary,
    compactionTsMs,
    openingRequest,
    turns: cleanedTurns,
    latestTurnTsMs,
  };
}

function cleanAgyUserContent(raw) {
  let s = String(raw || '').trim();
  const reqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) {
    s = reqMatch[1].trim();
  }
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
  return s;
}

function cleanAgyCheckpointContent(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^#\s*Resuming from a compaction\s*\n+/i, '').trim();
  return s;
}

async function readLineFromFile(filePath, targetLineIdx) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const lines = raw.split('\n');
    const line = lines[targetLineIdx];
    if (!line) return null;
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/**
 * Parse an Antigravity CLI `transcript.jsonl` (with optional `transcript_full.jsonl` fallback
 * when the latest CHECKPOINT has `truncated_fields: ["content"]`).
 */
export async function parseAgyConversationFile(
  transcriptPath,
  { sinceTimestampMs = 0 } = {}
) {
  const raw = await readFile(transcriptPath, 'utf8');
  const fullPath = transcriptPath.endsWith('transcript.jsonl')
    ? transcriptPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl')
    : '';
  return parseAgyConversationText(raw, {
    sinceTimestampMs,
    loadFullLine: fullPath ? (lineIdx) => readLineFromFile(fullPath, lineIdx) : null,
  });
}

export async function parseAgyConversationText(
  rawText,
  { sinceTimestampMs = 0, loadFullLine = null } = {}
) {
  const lines = String(rawText || '').split('\n');
  const records = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx].trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    try {
      records.push({ lineIdx: idx, rec: JSON.parse(trimmed) });
    } catch {
      // skip
    }
  }

  let compactionSummary = '';
  let compactionTsMs = 0;
  let startIdx = 0;

  if (sinceTimestampMs <= 0) {
    for (let i = records.length - 1; i >= 0; i--) {
      const { lineIdx, rec } = records[i];
      if (rec?.type === 'CHECKPOINT') {
        let content = String(rec.content || '');
        if (
          typeof loadFullLine === 'function' &&
          Array.isArray(rec.truncated_fields) &&
          rec.truncated_fields.includes('content')
        ) {
          const fullRec = await loadFullLine(lineIdx);
          if (fullRec?.content && String(fullRec.content).length > content.length) {
            content = String(fullRec.content);
          }
        }
        compactionSummary = cleanAgyCheckpointContent(content);
        const ts = rec.created_at ? Date.parse(rec.created_at) : 0;
        compactionTsMs = Number.isFinite(ts) ? ts : 0;
        startIdx = i + 1;
        break;
      }
    }
  }

  let openingRequest = '';
  if (!compactionSummary && sinceTimestampMs <= 0) {
    for (const { rec } of records) {
      if (rec?.type === 'USER_INPUT') {
        const u = cleanAgyUserContent(rec.content);
        if (u) {
          openingRequest = u;
          break;
        }
      }
    }
  }

  const turns = [];
  let latestTurnTsMs = compactionTsMs;

  for (let i = startIdx; i < records.length; i++) {
    const { rec } = records[i];
    const ts = rec?.created_at ? Date.parse(rec.created_at) : 0;
    const tsMs = Number.isFinite(ts) ? ts : 0;
    if (tsMs > latestTurnTsMs) latestTurnTsMs = tsMs;
    if (sinceTimestampMs > 0 && tsMs > 0 && tsMs <= sinceTimestampMs) continue;

    if (rec?.type === 'USER_INPUT') {
      const text = cleanAgyUserContent(rec.content);
      if (text) turns.push({ role: 'user', text, tools: [], tsMs });
      continue;
    }

    if (rec?.type === 'PLANNER_RESPONSE') {
      const text = String(rec.content || '').trim();
      const tools = [];
      if (Array.isArray(rec.tool_calls)) {
        for (const tc of rec.tool_calls) {
          if (tc?.name) tools.push(summarizeToolCall(tc.name, tc.args));
        }
      }
      if (!text && tools.length === 0) continue;
      const last = turns[turns.length - 1];
      if (last && last.role === 'assistant') {
        if (text) last.text = last.text ? `${last.text}\n\n${text}` : text;
        for (const t of tools) {
          if (!last.tools.includes(t)) last.tools.push(t);
        }
        if (tsMs > last.tsMs) last.tsMs = tsMs;
      } else {
        turns.push({ role: 'assistant', text, tools, tsMs });
      }
    }
  }

  return {
    compactionSummary,
    compactionTsMs,
    openingRequest,
    turns: turns.filter((t) => t.text || t.tools.length > 0),
    latestTurnTsMs,
  };
}

function isCodexBoilerplateUserText(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (s.startsWith('# AGENTS.md instructions for ')) return true;
  if (s.startsWith('<environment_context>')) return true;
  if (s.startsWith('<permissions instructions>')) return true;
  return false;
}

/**
 * Pure parser for Codex CLI native `rollout-*.jsonl` transcripts.
 */
export function parseCodexConversationText(rawText, { sinceTimestampMs = 0 } = {}) {
  const lines = String(rawText || '').split('\n');
  const turns = [];
  let latestTurnTsMs = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const ts = rec?.timestamp ? Date.parse(rec.timestamp) : 0;
    const tsMs = Number.isFinite(ts) ? ts : 0;
    if (tsMs > latestTurnTsMs) latestTurnTsMs = tsMs;
    if (sinceTimestampMs > 0 && tsMs > 0 && tsMs <= sinceTimestampMs) continue;

    if (rec?.type === 'response_item' && rec.payload?.type === 'message') {
      const role = rec.payload.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const content = Array.isArray(rec.payload.content) ? rec.payload.content : [];
      const texts = content
        .filter((b) => (b?.type === 'input_text' || b?.type === 'output_text') && typeof b.text === 'string')
        .map((b) => b.text.trim())
        .filter(Boolean);
      const joined = texts.join('\n\n').trim();
      if (!joined) continue;
      if (role === 'user' && isCodexBoilerplateUserText(joined)) continue;
      turns.push({ role, text: joined, tools: [], tsMs });
    } else if (rec?.type === 'response_item' && rec.payload?.type === 'function_call') {
      const name = rec.payload.name || 'tool';
      let argsObj = null;
      if (typeof rec.payload.arguments === 'string') {
        try {
          argsObj = JSON.parse(rec.payload.arguments);
        } catch {
          argsObj = null;
        }
      }
      const toolLabel = summarizeToolCall(name, argsObj);
      const last = turns[turns.length - 1];
      if (last && last.role === 'assistant') {
        if (!last.tools.includes(toolLabel)) last.tools.push(toolLabel);
      } else {
        turns.push({ role: 'assistant', text: '', tools: [toolLabel], tsMs });
      }
    }
  }

  return {
    compactionSummary: '',
    compactionTsMs: 0,
    openingRequest: turns.find((t) => t.role === 'user')?.text || '',
    turns: turns.filter((t) => t.text || t.tools.length > 0),
    latestTurnTsMs,
  };
}

function defaultExecGit(cwd, args) {
  return new Promise((resolvePromise) => {
    execFile('git', args, { cwd, timeout: 4000, maxBuffer: 512 * 1024 }, (err, stdout) => {
      if (err) {
        resolvePromise('');
        return;
      }
      resolvePromise(String(stdout || '').trim());
    });
  });
}

/**
 * Collect deterministic live workspace ground truth (~100ms): cwd, git branch/commits/status,
 * and active sibling `hc` terminals in the same repo.
 */
export async function collectWorkspaceGroundTruth({
  cwd = '',
  hc = null,
  activeTarget = '',
  execGit = defaultExecGit,
} = {}) {
  const cleanCwd = String(cwd || '').trim();
  let branch = '';
  let recentCommits = '';
  let gitStatus = '';

  if (cleanCwd) {
    [branch, recentCommits, gitStatus] = await Promise.all([
      execGit(cleanCwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
      execGit(cleanCwd, ['log', '--oneline', '-5']),
      execGit(cleanCwd, ['status', '--short']),
    ]);
  }

  const statusLines = gitStatus ? gitStatus.split('\n').filter(Boolean) : [];
  const truncatedStatus =
    statusLines.length > 40
      ? [...statusLines.slice(0, 40), `... (+${statusLines.length - 40} more modified/untracked files)`].join('\n')
      : statusLines.join('\n');

  const siblingSessions = [];
  if (hc && typeof hc.list === 'function') {
    try {
      const terms = await hc.list();
      for (const t of terms) {
        if (!t || t.state !== 'live') continue;
        if (t.name === activeTarget || t.address === activeTarget) continue;
        if (!t.name && !t.where) continue;
        // Include named agent terminals (especially worker lanes in same repo or worktrees)
        const isAgent = t.agent && t.agent !== 'zsh' && t.agent !== 'bash';
        if (!isAgent) continue;
        siblingSessions.push({
          name: t.name || t.address,
          address: t.address,
          agent: t.agent,
          status: t.status || 'live',
          cwd: t.cwd || '',
        });
      }
    } catch {
      // Non-fatal
    }
  }

  return {
    cwd: cleanCwd,
    branch,
    recentCommits,
    gitStatus: truncatedStatus,
    siblingSessions: siblingSessions.slice(0, 15),
  };
}

function formatTurnBlock(turn, idx) {
  const label = turn.role === 'user' ? 'User' : 'Assistant';
  const timeStr = turn.tsMs ? new Date(turn.tsMs).toISOString().replace(/\.\d{3}Z$/, 'Z') : '';
  const header = `### Turn ${idx + 1} — ${label}${timeStr ? ` (${timeStr})` : ''}`;
  const parts = [header];
  if (turn.tools && turn.tools.length > 0) {
    const shown = turn.tools.slice(0, 12);
    const more = turn.tools.length > 12 ? ` (+${turn.tools.length - 12} more)` : '';
    parts.push(`_Activity: ${shown.join(', ')}${more}_`);
  }
  if (turn.text) {
    parts.push(turn.text);
  }
  return parts.join('\n');
}

function clampText(text, maxChars, keepTail = false) {
  const s = String(text || '');
  if (s.length <= maxChars) return s;
  if (keepTail) {
    return `[... truncated earlier ${s.length - maxChars} chars ...]\n` + s.slice(s.length - maxChars);
  }
  return s.slice(0, maxChars) + `\n[... truncated ${s.length - maxChars} chars ...]`;
}

function renderGroundTruthSection(gt) {
  const lines = ['## Live Workspace Ground Truth'];
  if (gt.cwd) lines.push(`- Working directory: \`${gt.cwd}\``);
  if (gt.branch) lines.push(`- Git branch: \`${gt.branch}\``);
  if (gt.recentCommits) {
    lines.push('- Recent commits:');
    lines.push('```text');
    lines.push(gt.recentCommits);
    lines.push('```');
  }
  if (gt.gitStatus) {
    lines.push('- Working tree (`git status --short`):');
    lines.push('```text');
    lines.push(gt.gitStatus);
    lines.push('```');
  } else if (gt.branch) {
    lines.push('- Working tree: clean');
  }
  if (gt.siblingSessions && gt.siblingSessions.length > 0) {
    lines.push('- Active sibling `hc` agent sessions on this machine:');
    for (const s of gt.siblingSessions) {
      lines.push(`  - \`${s.name}\` (${s.agent}, ${s.status}, cwd=\`${s.cwd}\`)`);
    }
  }
  return lines.join('\n');
}

/**
 * Build a deterministic, zero-LLM context handoff pack + full clean local archive file.
 * Supports both `full` (fresh provider switch) and `delta` (returning-provider switch-back).
 */
export async function buildContextHandoffPack({
  mode = 'full',
  oldTarget,
  oldProvider = 'unknown',
  toTarget,
  toProvider = 'unknown',
  oldInfo = null,
  sinceTimestampMs = 0,
  hc = null,
  screenFallbackText = '',
  handoffDir = DEFAULT_HANDOFF_DIR,
  threadKey = 'session',
  maxChars = 48_000,
  maxDeltaChars = 24_000,
  nowMs = Date.now(),
  resolveOptions = {},
  execGit = defaultExecGit,
} = {}) {
  const effectiveOldProvider = oldProvider !== 'unknown' ? oldProvider : detectProviderFromInfo(oldInfo);
  const { transcriptPath } = await resolveNativeTranscript(oldInfo, resolveOptions);

  let sourceKind = 'terminal_fallback';
  let extracted = {
    compactionSummary: '',
    compactionTsMs: 0,
    openingRequest: '',
    turns: [],
    latestTurnTsMs: 0,
  };

  if (transcriptPath) {
    try {
      if (effectiveOldProvider === 'claude') {
        const [{ text: tailText, truncated }, headText] = await Promise.all([
          readTailBytes(transcriptPath, 12 * 1024 * 1024),
          readHeadBytes(transcriptPath, 64 * 1024),
        ]);
        extracted = parseClaudeConversationText(tailText, {
          headText: truncated ? headText : '',
          sinceTimestampMs: mode === 'delta' ? sinceTimestampMs : 0,
        });
        sourceKind = 'claude_native_jsonl';
      } else if (effectiveOldProvider === 'agy') {
        extracted = await parseAgyConversationFile(transcriptPath, {
          sinceTimestampMs: mode === 'delta' ? sinceTimestampMs : 0,
        });
        sourceKind = 'agy_native_jsonl';
      } else if (effectiveOldProvider === 'codex') {
        const { text: tailText } = await readTailBytes(transcriptPath, 12 * 1024 * 1024);
        extracted = parseCodexConversationText(tailText, {
          sinceTimestampMs: mode === 'delta' ? sinceTimestampMs : 0,
        });
        sourceKind = 'codex_native_jsonl';
      }
    } catch {
      sourceKind = 'terminal_fallback';
    }
  }

  // Fallback to terminal scrollback only when native transcript is unavailable
  // (Skip in delta mode if the outgoing session never completed a single turn, e.g. stayed on a boot trust dialog)
  const skipZeroTurnBootFallback =
    mode === 'delta' &&
    oldInfo &&
    Number(oldInfo.turn || 0) === 0;
  if (sourceKind === 'terminal_fallback' && !skipZeroTurnBootFallback) {
    let rawScreen = screenFallbackText;
    if (!rawScreen && hc && typeof hc.read === 'function' && oldTarget) {
      const snap = await hc.read(oldTarget, 200).catch(() => ({ text: '' }));
      rawScreen = snap?.text || '';
    }
    if (rawScreen && rawScreen.trim()) {
      extracted.turns = [
        {
          role: 'assistant',
          text: `[Captured terminal scrollback from ${oldTarget}]\n${rawScreen.trim()}`,
          tools: [],
          tsMs: nowMs,
        },
      ];
    }
  }

  const cwd = oldInfo?.foreground?.cwd || oldInfo?.cwd || '';
  const groundTruth = await collectWorkspaceGroundTruth({
    cwd,
    hc,
    activeTarget: oldTarget,
    execGit,
  });

  await mkdir(handoffDir, { recursive: true });
  const slug = sanitizeFileSegment(threadKey);
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-');
  const handoffFile = resolve(handoffDir, `${slug}-${mode}-${stamp}.md`);
  const archiveFile = resolve(handoffDir, `${slug}-archive-${stamp}.md`);

  // Write complete, untruncated clean archive for on-demand grep/read
  const archiveSections = [
    `# Clean Conversation Archive (${oldTarget} / ${effectiveOldProvider})`,
    `- Exported at: ${new Date(nowMs).toISOString()}`,
    `- Source: ${sourceKind}${transcriptPath ? ` (\`${transcriptPath}\`)` : ''}`,
    `- Total turns extracted: ${extracted.turns.length}`,
  ];
  if (extracted.compactionSummary) {
    archiveSections.push('\n## Latest Native Compaction Summary\n\n' + extracted.compactionSummary);
  }
  if (extracted.turns.length > 0) {
    archiveSections.push(
      '\n## Conversation Turns\n\n' +
        extracted.turns.map((t, i) => formatTurnBlock(t, i)).join('\n\n')
    );
  }
  await writeFile(archiveFile, archiveSections.join('\n') + '\n', 'utf8');

  // Build budgeted handoff markdown
  const budget = mode === 'delta' ? maxDeltaChars : maxChars;
  const headerLines =
    mode === 'delta'
      ? [
          `# Thread Continuity Delta (${oldTarget} [${effectiveOldProvider}] -> ${toTarget} [${toProvider}])`,
          'You are resuming your previously parked session on this thread.',
          `While you were parked, \`${oldTarget}\` (${effectiveOldProvider}) handled the turns listed below.`,
          'Treat the delta below and the live workspace state as the latest ground truth superseding anything older in your memory.',
          `Full clean archive for on-demand lookup: \`${archiveFile}\``,
        ]
      : [
          `# Thread Continuity Handoff (${oldTarget} [${effectiveOldProvider}] -> ${toTarget} [${toProvider}])`,
          `You are taking over this ongoing session in-place from \`${oldTarget}\` (${effectiveOldProvider}).`,
          'Treat the prior summary, recent turns, and live workspace state below as factual prior context.',
          'Do not claim to have run commands or edited files you have not verified; inspect the workspace or read the archive file if any earlier detail is needed.',
          `Full clean archive for on-demand lookup: \`${archiveFile}\``,
        ];

  const headerBlock = headerLines.join('\n');
  const gtBlock = renderGroundTruthSection(groundTruth);

  let usedChars = headerBlock.length + gtBlock.length + 200;
  let summaryBlock = '';
  let openingBlock = '';

  if (mode === 'full') {
    if (extracted.compactionSummary) {
      const summaryBudget = Math.min(20_000, Math.floor(budget * 0.42));
      const clamped = clampText(extracted.compactionSummary, summaryBudget, true);
      summaryBlock = `## Prior Native Compaction Summary (from ${effectiveOldProvider})\n\n${clamped}`;
      usedChars += summaryBlock.length;
    } else if (extracted.openingRequest && extracted.turns.length > 4) {
      const clampedOpening = clampText(extracted.openingRequest, 3_000, false);
      openingBlock = `## Original Opening Request\n\n${clampedOpening}`;
      usedChars += openingBlock.length;
    }
  }

  const remainingForTurns = Math.max(4_000, budget - usedChars);
  const allTurns = extracted.turns;
  const selectedTurnBlocks = [];
  let turnsChars = 0;

  // Pack newest turns backward so the most recent work is always verbatim
  for (let i = allTurns.length - 1; i >= 0; i--) {
    const rawBlock = formatTurnBlock(allTurns[i], i);
    const block =
      selectedTurnBlocks.length === 0
        ? clampText(rawBlock, remainingForTurns, true)
        : rawBlock;

    if (selectedTurnBlocks.length > 0 && turnsChars + block.length + 4 > remainingForTurns) {
      break;
    }
    selectedTurnBlocks.unshift(block);
    turnsChars += block.length + 4;
  }

  const includedTurns = selectedTurnBlocks.length;
  const omittedTurns = Math.max(0, allTurns.length - includedTurns);
  const deltaOverflow = mode === 'delta' && (omittedTurns > 0 || turnsChars > maxDeltaChars);

  const bodySections = [headerBlock, gtBlock];
  if (summaryBlock) bodySections.push(summaryBlock);
  if (openingBlock) bodySections.push(openingBlock);

  if (allTurns.length === 0) {
    bodySections.push(
      mode === 'delta'
        ? '## Turns While Parked\n\n_No new conversation turns occurred while you were parked; rely on the live workspace ground truth above._'
        : '## Recent Conversation Turns\n\n_No prior conversation turns were found in the outgoing session._'
    );
  } else {
    const omittedNotice =
      omittedTurns > 0
        ? `_Omitted ${omittedTurns} earlier turn(s) to fit the handoff budget. Read or grep \`${archiveFile}\` if you need older details._\n\n`
        : '';
    const title =
      mode === 'delta'
        ? `## Delta Turns While Parked (${includedTurns}/${allTurns.length})`
        : `## Recent Conversation Turns (${includedTurns}/${allTurns.length})`;
    bodySections.push(`${title}\n\n${omittedNotice}${selectedTurnBlocks.join('\n\n')}`);
  }

  const handoffMarkdown = bodySections.join('\n\n') + '\n';
  await writeFile(handoffFile, handoffMarkdown, 'utf8');

  const approxTokens = Math.ceil(handoffMarkdown.length / 3.5);
  const lastTurnPreview = allTurns.length > 0 ? allTurns[allTurns.length - 1] : null;

  return {
    handoffFile,
    archiveFile,
    handoffMarkdown,
    groundTruth,
    stats: {
      mode,
      sourceKind,
      transcriptPath: transcriptPath || null,
      hadCompactionSummary: Boolean(extracted.compactionSummary),
      totalTurns: allTurns.length,
      includedTurns,
      omittedTurns,
      chars: handoffMarkdown.length,
      approxTokens,
      deltaOverflow,
      latestTurnTsMs: extracted.latestTurnTsMs || nowMs,
      lastTurnRole: lastTurnPreview?.role || '',
      lastTurnSnippet: lastTurnPreview?.text
        ? lastTurnPreview.text.replace(/\s+/g, ' ').slice(0, 120)
        : '',
    },
  };
}

/**
 * Format the compact PTY-safe lazy injection header prepended to the first user message
 * after a `!switch`. Keeps PTY input small (~450 chars) while letting the new CLI read
 * the lossless UTF-8 Markdown handoff file in one fast Read tool call.
 */
export function formatLazyHandoffPrompt({ pendingHandoff, userPrompt }) {
  if (!pendingHandoff?.handoffFile) return userPrompt;
  const modeLabel = pendingHandoff.mode === 'delta' ? 'returning-provider delta' : 'full context handoff';
  const stats = pendingHandoff.stats || {};
  const lines = [
    `[Context Handoff (${modeLabel}): ${pendingHandoff.fromTarget} (${pendingHandoff.fromProvider}) -> ${pendingHandoff.toTarget} (${pendingHandoff.toProvider})]`,
    `Before answering the user's request below, read this handoff brief in full: ${pendingHandoff.handoffFile}`,
    ...(pendingHandoff.archiveFile
      ? [`Full clean conversation archive (read/grep only if earlier details are needed): ${pendingHandoff.archiveFile}`]
      : []),
    `Summary: source=${stats.sourceKind || 'native'}, turns=${stats.includedTurns ?? '?'}/${stats.totalTurns ?? '?'}${stats.hadCompactionSummary ? ', includes prior native compaction summary' : ''}.`,
    'Continue seamlessly with all ongoing decisions, repo conventions, and role context.',
    '',
    '[Current User Request]',
    String(userPrompt || '').trim(),
  ];
  return lines.join('\n');
}

/**
 * Safety guard mirroring T3 Code: check whether the outgoing session has active foreground work
 * or active background task records before switching away.
 */
export function checkSessionBusyForSwitch(info, screenText = '') {
  const activeRecords = [];
  if (info?.records && typeof info.records === 'object') {
    for (const [id, rec] of Object.entries(info.records)) {
      if (rec && rec.state === 'working') {
        activeRecords.push({ id, title: rec.title || id, app: rec.app || '' });
      }
    }
  }

  const fgWorking =
    info?.status?.state === 'working' &&
    (!screenText || (!isForegroundPromptIdle(screenText) && hasActiveForegroundSpinner(screenText)));

  if (fgWorking) {
    return {
      busy: true,
      reason: 'foreground_working',
      activeRecords,
    };
  }
  if (activeRecords.length > 0) {
    return {
      busy: true,
      reason: 'background_records',
      activeRecords,
    };
  }
  return {
    busy: false,
    reason: 'idle',
    activeRecords: [],
  };
}
