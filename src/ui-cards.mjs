import { stat, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { isSensitiveFilePath, isWrappedPathContinuation } from './attachments.mjs';

const ALLOWED_CARD_KEYS = new Set([
  'question',
  'prompt',
  'options',
  'actions',
  'submitLabel',
  'cancelLabel',
  'fieldId',
  'fieldLabel',
  'fallbackText',
  'multiSelect',
  'deadline',
]);

function runExec(bin, args, { timeoutMs = 60000 } = {}) {
  return new Promise((res, rej) => {
    execFile(bin, args, { maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        rej(new Error((stderr || stdout || err.message).trim()));
        return;
      }
      res(stdout);
    });
  });
}

function parseUploadedFileId(output) {
  const idx = output.indexOf('{');
  if (idx !== -1) {
    try {
      const parsed = JSON.parse(output.slice(idx));
      const direct =
        parsed?.details?.fileId ||
        parsed?.details?.file?.id ||
        parsed?.details?.id ||
        parsed?.fileId ||
        parsed?.id;
      if (typeof direct === 'string' && direct.trim()) return direct.trim();
    } catch {
      // fall through
    }
  }
  const linkMatch = output.match(/\/files\/([A-Za-z0-9_-]+)/);
  if (linkMatch) return linkMatch[1];
  return null;
}

function stripQuotes(s) {
  let p = String(s || '').trim();
  if (
    (p.startsWith('`') && p.endsWith('`')) ||
    (p.startsWith('"') && p.endsWith('"')) ||
    (p.startsWith("'") && p.endsWith("'"))
  ) {
    p = p.slice(1, -1).trim();
  }
  return p;
}

/**
 * Repair raw newlines introduced by terminal soft-wrapping inside JSON string literals.
 * Leaves valid JSON untouched.
 */
export function repairTuiWrappedJson(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }

    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }

    if (ch === '\\') {
      out += ch;
      escaped = true;
      continue;
    }

    if (ch === '"') {
      out += ch;
      inString = false;
      continue;
    }

    if (ch === '\n') {
      // Consume leading TUI margin spaces on the wrapped continuation line
      let nextIdx = i + 1;
      while (nextIdx < text.length && (text[nextIdx] === ' ' || text[nextIdx] === '\t')) {
        nextIdx++;
      }
      const prevChar = out.length > 0 ? out[out.length - 1] : '';
      const nextChar = nextIdx < text.length ? text[nextIdx] : '';
      const needsSpace =
        /[A-Za-z0-9=,:;.!?)]/.test(prevChar) &&
        /[A-Za-z0-9(#\/-]/.test(nextChar);
      if (needsSpace) out += ' ';
      i = nextIdx - 1;
      continue;
    }

    out += ch;
  }

  return out;
}

export function parseCardJson(raw) {
  const trimmed = String(raw || '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    return JSON.parse(repairTuiWrappedJson(trimmed));
  }
}

/**
 * Strict schema check for bare/indented JSON blocks (after TUIs like agy or Claude Code
 * strip ```kylon-card markdown fences), preventing false positives on ordinary code JSON.
 */
export function isValidCardSpec(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const keys = Object.keys(obj);
  if (keys.length === 0 || keys.some((k) => !ALLOWED_CARD_KEYS.has(k))) return false;

  const question = typeof obj.question === 'string'
    ? obj.question.trim()
    : typeof obj.prompt === 'string'
      ? obj.prompt.trim()
      : '';
  if (!question) return false;

  const validOptions = Array.isArray(obj.options)
    ? obj.options.filter(
        (opt) =>
          (typeof opt === 'string' && opt.trim().length > 0) ||
          (opt && typeof opt === 'object' && typeof opt.label === 'string' && opt.label.trim().length > 0)
      )
    : [];
  const validActions = Array.isArray(obj.actions)
    ? obj.actions.filter((a) => a && typeof a === 'object' && typeof a.label === 'string' && a.label.trim().length > 0)
    : [];
  const hasSubmitLabel = typeof obj.submitLabel === 'string' && obj.submitLabel.trim().length > 0;

  return validOptions.length >= 2 || validActions.length >= 1 || hasSubmitLabel;
}

/**
 * Extract bare or indented `{ ... }` JSON blocks that strictly match the `kylon-card` schema.
 * This handles TUIs (like agy and Claude Code) that strip ```kylon-card markdown fences and
 * render code blocks as 4-space indented text.
 */
function extractBareCardJsonBlocks(text, cardSpecs) {
  let working = text;
  let searchFrom = 0;

  while (searchFrom < working.length) {
    // Match `{` starting on its own line (with optional leading whitespace)
    const slice = working.slice(searchFrom);
    const startMatch = slice.match(/(?:^|\n)[ \t]*\{/);
    if (!startMatch) break;

    const matchOffset = searchFrom + startMatch.index;
    const blockStart = working.indexOf('{', matchOffset);
    const lineStart = startMatch[0].startsWith('\n') ? matchOffset + 1 : matchOffset;

    // Walk balanced braces while respecting string literals
    let depth = 0;
    let inString = false;
    let escaped = false;
    let blockEnd = -1;

    for (let i = blockStart; i < working.length; i++) {
      const ch = working[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          blockEnd = i;
          break;
        }
      }
    }

    if (blockEnd === -1) {
      searchFrom = blockStart + 1;
      continue;
    }

    // Ensure closing `}` is followed only by trailing whitespace on its line
    const nextNewline = working.indexOf('\n', blockEnd + 1);
    const lineEnd = nextNewline === -1 ? working.length : nextNewline;
    const trailing = working.slice(blockEnd + 1, lineEnd);
    if (trailing.trim() !== '') {
      searchFrom = blockEnd + 1;
      continue;
    }

    const candidateRaw = working.slice(blockStart, blockEnd + 1);
    let parsed = null;
    try {
      parsed = parseCardJson(candidateRaw);
    } catch {
      parsed = null;
    }

    if (parsed && isValidCardSpec(parsed)) {
      cardSpecs.push(parsed);
      const removeEnd = nextNewline === -1 ? working.length : nextNewline + 1;
      working = working.slice(0, lineStart) + working.slice(removeEnd);
      searchFrom = lineStart;
    } else {
      searchFrom = blockEnd + 1;
    }
  }

  return working;
}

/**
 * Extract `KYLON_HTML: <path> [| <title>]` directives and Kylon interactive cards:
 *  - ```` ```kylon-card ... ``` ```` fenced JSON
 *  - `KYLON_CARD_BEGIN` ... `KYLON_CARD_END` delimited JSON (TUI-safe)
 *  - `KYLON_CARD: <json-file-path>` file reference (TUI-wrap-safe)
 *  - Bare/indented JSON matching the strict `kylon-card` schema (for TUIs that strip fences)
 */
export function extractRichUiDirectives(text) {
  let working = String(text || '').replace(/\r\n/g, '\n');
  const htmlItems = [];
  const cardSpecs = [];
  const cardFilePaths = [];
  const parseWarnings = [];

  // 1. Extract inline ```kylon-card ... ``` fenced blocks
  working = working.replace(/```kylon-card\s*\n([\s\S]*?)```/gi, (_full, body) => {
    try {
      const parsed = parseCardJson(body);
      cardSpecs.push(parsed);
    } catch (err) {
      parseWarnings.push(`KYLON_CARD JSON 解析失败：${err.message}`);
    }
    return '';
  });

  // 2. Extract explicit KYLON_CARD_BEGIN ... KYLON_CARD_END blocks (survives TUI markdown rendering)
  working = working.replace(/^[ \t]*KYLON_CARD_BEGIN[ \t]*\n([\s\S]*?)^[ \t]*KYLON_CARD_END[ \t]*$/gim, (_full, body) => {
    try {
      const parsed = parseCardJson(body);
      cardSpecs.push(parsed);
    } catch (err) {
      parseWarnings.push(`KYLON_CARD_BEGIN/END JSON 解析失败：${err.message}`);
    }
    return '';
  });

  // 3. Extract single-line KYLON_HTML and KYLON_CARD file directives (joining TUI-wrapped long paths)
  const keptLines = [];
  const lines = working.split('\n');
  let inCodeFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      keptLines.push(line);
      continue;
    }
    if (inCodeFence) {
      keptLines.push(line);
      continue;
    }
    const htmlMatch = line.match(/^\s*(?:[-*]\s*)?KYLON_HTML\s*[:：]\s*(.+?)\s*$/i);
    if (htmlMatch) {
      let raw = htmlMatch[1].trim();
      while (i + 1 < lines.length && !raw.includes('|')) {
        const nextLine = lines[i + 1];
        if (/^\s*```/.test(nextLine)) break;
        const nextTrimmed = nextLine.trim();
        const nextPipeIdx = nextTrimmed.indexOf('|');
        const nextPathPart = nextPipeIdx !== -1 ? nextTrimmed.slice(0, nextPipeIdx).trim() : nextTrimmed;
        if (!isWrappedPathContinuation(raw, nextPathPart)) break;
        raw += nextTrimmed;
        i++;
      }
      const pipeIdx = raw.indexOf('|');
      const filePath = stripQuotes(pipeIdx !== -1 ? raw.slice(0, pipeIdx) : raw);
      const title = pipeIdx !== -1 ? raw.slice(pipeIdx + 1).trim() : '';
      if (filePath) {
        htmlItems.push({ path: filePath, title });
      }
      continue;
    }

    const cardFileMatch = line.match(/^\s*(?:[-*]\s*)?KYLON_CARD\s*[:：]\s*(.+?)\s*$/i);
    if (cardFileMatch) {
      let rawPath = cardFileMatch[1].trim();
      while (i + 1 < lines.length && !/^\s*```/.test(lines[i + 1]) && isWrappedPathContinuation(rawPath, lines[i + 1])) {
        rawPath += lines[i + 1].trim();
        i++;
      }
      const filePath = stripQuotes(rawPath);
      if (filePath) cardFilePaths.push(filePath);
      continue;
    }

    keptLines.push(line);
  }

  working = keptLines.join('\n');

  // 4. Extract TUI-rendered bare/indented JSON blocks matching strict kylon-card schema
  working = extractBareCardJsonBlocks(working, cardSpecs);

  const cleanedText = working
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanedText, htmlItems, cardSpecs, cardFilePaths, parseWarnings };
}

const LEADING_CODE_OR_ID_RE = /^(?:[`*#]*\d+\b|[`*]*[A-Z]{1,6}[-_#]\d+\b|[`*]*PR\s*#?\d+\b|[`*]*[a-f0-9]{8,}\b)/;

/**
 * Ensure a Kylon card's first line leads with plain words rather than an internal
 * code/ID token (e.g. `DS-118`, `F-045`, `PR #1775`), satisfying Kylon's card lint.
 */
export function normalizeCardLeadQuestion(rawQuestion) {
  const q = String(rawQuestion || '').trim();
  if (!q) return q;
  if (LEADING_CODE_OR_ID_RE.test(q)) {
    return `请确认：${q}`;
  }
  return q;
}

/**
 * Compile a compact Chief card spec into a valid Kylon `ui send` payload.
 */
export function compileKylonCard(spec) {
  // Allow trusted router-built native multi-field cards (`{ blocks, actions, fallbackText }`) directly
  if (Array.isArray(spec?.blocks) && spec.blocks.length > 0 && Array.isArray(spec?.actions)) {
    const blocks = spec.blocks.map((b, idx) =>
      idx === 0 && b?.type === 'markdown' && typeof b.content === 'string'
        ? { ...b, content: normalizeCardLeadQuestion(b.content) }
        : b
    );
    const fallbackText = String(
      spec.fallbackText || (blocks[0]?.type === 'markdown' ? blocks[0].content : '请确认操作')
    ).trim();
    return { blocks, actions: spec.actions, fallbackText };
  }

  const rawQuestion = String(spec?.question || spec?.prompt || '').trim();
  if (!rawQuestion) {
    throw new Error('Card spec requires a non-empty `question`.');
  }
  const question = normalizeCardLeadQuestion(rawQuestion);

  const rawOptions = Array.isArray(spec?.options) ? spec.options : [];
  const options = rawOptions
    .slice(0, 25)
    .map((opt, idx) => {
      if (typeof opt === 'string') {
        const clean = opt.trim();
        return clean ? { label: clean, value: clean.slice(0, 120) || `opt_${idx + 1}` } : null;
      }
      if (opt && typeof opt === 'object' && opt.label) {
        const cleanLabel = String(opt.label).trim();
        const item = {
          label: cleanLabel,
          value: String(opt.value || cleanLabel || `opt_${idx + 1}`).trim().slice(0, 120),
        };
        if (opt.description) item.description = String(opt.description).trim();
        return item;
      }
      return null;
    })
    .filter(Boolean);

  const blocks = [{ type: 'markdown', content: question }];
  if (options.length >= 2) {
    blocks.push({
      type: 'field_group',
      fields: [
        {
          type: spec?.multiSelect === true ? 'checkbox_group' : 'radio_group',
          fieldId: String(spec.fieldId || 'chief_choice'),
          label: String(spec.fieldLabel || '请选择'),
          options,
        },
      ],
    });
  }

  const actions = [];
  if (Array.isArray(spec?.actions) && spec.actions.length > 0) {
    for (const a of spec.actions.slice(0, 4)) {
      if (!a?.label) continue;
      const btn = {
        type: 'button',
        actionId: String(a.actionId || `action_${actions.length + 1}`),
        label: String(a.label),
        style: a.style === 'danger' || a.style === 'secondary' ? a.style : 'primary',
      };
      // Kylon rejects `description` on non-primary actions without a message preview
      if (a.description && typeof a.description === 'string' && (btn.style === 'primary' || a.preview)) {
        btn.description = a.description.trim();
      }
      if (a.confirm && typeof a.confirm === 'object') {
        btn.confirm = a.confirm;
      }
      if (a.input && typeof a.input === 'object') {
        btn.input = a.input;
      }
      actions.push(btn);
    }
  } else {
    actions.push({
      type: 'button',
      actionId: 'chief_confirm',
      label: String(spec.submitLabel || '确认并继续'),
      style: 'primary',
    });
    if (spec.cancelLabel !== false) {
      actions.push({
        type: 'button',
        actionId: 'chief_cancel',
        label: String(spec.cancelLabel || '暂不执行，先讨论'),
        style: 'secondary',
      });
    }
  }

  const optionSummary = options.length
    ? ' 选项：' + options.map((o, i) => `${i + 1}）${o.label}`).join('；')
    : '';
  const fallbackText = String(spec.fallbackText || `${question}${optionSummary}`).trim();

  return { blocks, actions, fallbackText };
}

/**
 * Upload local HTML artifacts and post native inline `html_preview` cards,
 * plus compile and send any requested `KYLON_CARD` interactive cards.
 */
export async function publishRichUi({
  htmlItems = [],
  cardSpecs = [],
  cardFilePaths = [],
  ctx,
  passRootFlag = false,
  kylonBin = process.env.KYLON_BIN || 'kylon',
  logger = () => {},
  exec = runExec,
  statFn = stat,
  readFileFn = readFile,
} = {}) {
  const warnings = [];
  let htmlPublished = 0;
  let cardsPublished = 0;

  if (!ctx?.workspaceId || !ctx?.roomId) {
    if (htmlItems.length > 0 || cardSpecs.length > 0 || cardFilePaths.length > 0) {
      warnings.push('缺少房间上下文，跳过卡片/HTML 预览发布。');
    }
    return { htmlPublished, cardsPublished, warnings };
  }

  const scopeArgs = ['--scope-workspace', ctx.workspaceId, '--scope-room', ctx.roomId];
  const rootArgs = passRootFlag && ctx?.threadRootId ? ['--root', ctx.threadRootId] : [];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');

  // 1. Publish inline HTML preview cards
  for (const item of htmlItems.slice(0, 3)) {
    const absPath = resolve(item.path);
    if (isSensitiveFilePath(absPath)) {
      warnings.push(`已拦截敏感文件：\`${basename(absPath)}\``);
      continue;
    }
    const ext = extname(absPath).toLowerCase();
    if (ext !== '.html' && ext !== '.htm') {
      warnings.push(`KYLON_HTML 仅支持 .html 文件：\`${basename(absPath)}\``);
      continue;
    }
    try {
      const info = await statFn(absPath);
      if (!info.isFile()) {
        warnings.push(`HTML 路径不是普通文件：\`${item.path}\``);
        continue;
      }
    } catch {
      warnings.push(`未找到 HTML 文件：\`${item.path}\``);
      continue;
    }

    const safeName = basename(absPath).replace(/[^A-Za-z0-9._-]/g, '_');
    const dest = `/workspace/channels/${ctx.roomId}/chief-artifacts/${stamp}-${safeName}`;
    try {
      const uploadOut = await exec(kylonBin, [
        'workspace',
        'file',
        'upload',
        '--source',
        absPath,
        '--dest',
        dest,
        ...scopeArgs,
        '--json',
      ]);
      const fileId = parseUploadedFileId(uploadOut);
      if (!fileId) {
        warnings.push(`HTML 上传成功但未解析到 fileId：\`${basename(absPath)}\``);
        continue;
      }
      const title = item.title || basename(absPath, ext);
      const previewLink = `/preview/workspaces/${ctx.workspaceId}/files/${fileId}`;
      const blocks = [
        {
          type: 'item',
          presentation: 'html_preview',
          title,
          link: previewLink,
        },
      ];
      const tmp = await mkdtemp(join(tmpdir(), 'herdr-html-card-'));
      try {
        const blocksFile = join(tmp, 'blocks.json');
        await writeFile(blocksFile, JSON.stringify(blocks), 'utf8');
        await exec(kylonBin, [
          'workspace',
          'ui',
          'send',
          ...scopeArgs,
          ...rootArgs,
          '--blocks-file',
          blocksFile,
          '--fallback-text',
          `${title} (${previewLink})`,
        ]);
        htmlPublished++;
        logger(`published html_preview title="${title}" fileId=${fileId}`);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    } catch (err) {
      logger(`html_preview failed: ${err.message}`);
      warnings.push(`HTML 预览发布失败（\`${basename(absPath)}\`）：${err.message}`);
    }
  }

  // 2. Load any card JSON files
  const allCards = [...cardSpecs];
  for (const fp of cardFilePaths.slice(0, 2)) {
    try {
      const raw = await readFileFn(resolve(fp), 'utf8');
      allCards.push(parseCardJson(raw));
    } catch (err) {
      warnings.push(`读取 KYLON_CARD 文件失败（\`${fp}\`）：${err.message}`);
    }
  }

  // 3. Compile & send interactive cards (at most 1 interactive card per turn to stay clean)
  for (const spec of allCards.slice(0, 1)) {
    try {
      const { blocks, actions, fallbackText } = compileKylonCard(spec);
      const tmp = await mkdtemp(join(tmpdir(), 'herdr-ui-card-'));
      try {
        const blocksFile = join(tmp, 'blocks.json');
        const actionsFile = join(tmp, 'actions.json');
        await writeFile(blocksFile, JSON.stringify(blocks), 'utf8');
        await writeFile(actionsFile, JSON.stringify(actions), 'utf8');
        const baseArgs = [
          'workspace',
          'ui',
          'send',
          ...scopeArgs,
          ...rootArgs,
          '--interaction-mode',
          'single',
          '--blocks-file',
          blocksFile,
          '--actions-file',
          actionsFile,
          '--fallback-text',
          fallbackText,
        ];
        let out;
        try {
          out = await exec(kylonBin, baseArgs);
        } catch (firstErr) {
          const msg = String(firstErr?.message || '');
          let retryArgs = baseArgs;
          let shouldRetry = false;
          if (/keeps-earlier-cards|replaces|still open|earlier/i.test(msg)) {
            retryArgs = [...baseArgs, '--keeps-earlier-cards'];
            shouldRetry = true;
          }
          if (/Lead the card's first line/i.test(msg) && blocks[0]?.type === 'markdown') {
            const retriedBlocks = [
              { type: 'markdown', content: `请确认下一步决策：${blocks[0].content}` },
              ...blocks.slice(1),
            ];
            await writeFile(blocksFile, JSON.stringify(retriedBlocks), 'utf8');
            shouldRetry = true;
          }
          if (!shouldRetry) throw firstErr;
          try {
            out = await exec(kylonBin, retryArgs);
          } catch (secondErr) {
            const msg2 = String(secondErr?.message || '');
            if (!retryArgs.includes('--keeps-earlier-cards') && /keeps-earlier-cards|replaces|still open|earlier/i.test(msg2)) {
              out = await exec(kylonBin, [...retryArgs, '--keeps-earlier-cards']);
            } else {
              throw secondErr;
            }
          }
        }
        cardsPublished++;
        logger(
          `published interactive KYLON_CARD fields=${blocks[1]?.fields?.length ?? 0} options=${blocks[1]?.fields?.[0]?.options?.length ?? 0} out=${String(out || '').trim().slice(0, 120)}`
        );
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    } catch (err) {
      logger(`KYLON_CARD send failed: ${err.message}`);
      warnings.push(`交互卡片发送失败：${err.message}`);
    }
  }

  return { htmlPublished, cardsPublished, warnings };
}
