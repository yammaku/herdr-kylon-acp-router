import { stat } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSensitiveFilePath, uploadLocalFiles } from './attachments.mjs';

export const UPLOADABLE_FILE_LINK_EXTS = new Set([
  // Readable documents, reports, tables, decks
  '.md',
  '.markdown',
  '.txt',
  '.html',
  '.htm',
  '.pdf',
  '.csv',
  '.tsv',
  '.rtf',
  '.docx',
  '.xlsx',
  '.pptx',
  // Images
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.svg',
  '.heic',
  // Audio / Video
  '.mp4',
  '.mov',
  '.webm',
  '.mp3',
  '.m4a',
  '.wav',
  '.ogg',
]);

export const MAX_AUTO_FILE_LINK_UPLOADS = 5;
export const MAX_AUTO_FILE_LINK_BYTES = 25 * 1024 * 1024;

const SENSITIVE_DIR_PATTERNS = [
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)\.aws(?:\/|$)/i,
  /(?:^|\/)\.gnupg(?:\/|$)/i,
  /(?:^|\/)\.config\/herdr-acp-router(?:\/|$)/i,
  /^\/(?:private\/)?etc(?:\/|$)/i,
  /^\/System(?:\/|$)/i,
];

const KYLON_DIR_RE = /(?:^|\/)\.kylon(?:\/|$)/i;
const KYLON_AGENT_WORKDIR_RE = /(?:^|\/)\.kylon\/agents\/[^/]+\/workdir(?:\/|$)/i;

// Matches markdown links or image links targeting `file://...` outside code blocks/spans.
// Allows balanced single-level parentheses inside URLs (e.g. `file:///tmp/report(1).md`).
const FILE_LINK_RE = /(!?)\[([^\]]+)\]\((file:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g;

export function isSensitiveFileLinkPath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  if (!normalized) return true;
  if (isSensitiveFilePath(normalized)) return true;
  if (KYLON_DIR_RE.test(normalized) && !KYLON_AGENT_WORKDIR_RE.test(normalized)) {
    return true;
  }
  return SENSITIVE_DIR_PATTERNS.some((re) => re.test(normalized));
}

/**
 * Split markdown text into `{ isCode, text }` segments so fenced code blocks
 * (``` / ~~~) and inline backtick code spans are never rewritten.
 */
export function splitMarkdownCodeSegments(text) {
  const src = String(text || '');
  if (!src) return [];

  const segments = [];
  let buf = '';
  let i = 0;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  const flush = (isCode) => {
    if (buf) {
      segments.push({ isCode, text: buf });
      buf = '';
    }
  };

  while (i < src.length) {
    const atLineStart = i === 0 || src[i - 1] === '\n';

    if (inFence) {
      if (atLineStart) {
        let j = i;
        while (j < src.length && src[j] === ' ' && j - i < 3) j++;
        let k = j;
        while (k < src.length && src[k] === fenceChar) k++;
        if (k - j >= fenceLen) {
          let lineEnd = src.indexOf('\n', k);
          if (lineEnd === -1) lineEnd = src.length;
          const trailing = src.slice(k, lineEnd).trim();
          if (trailing === '') {
            const endIdx = lineEnd < src.length ? lineEnd + 1 : lineEnd;
            buf += src.slice(i, endIdx);
            flush(true);
            inFence = false;
            fenceChar = '';
            fenceLen = 0;
            i = endIdx;
            continue;
          }
        }
      }
      let nextNl = src.indexOf('\n', i);
      const endIdx = nextNl === -1 ? src.length : nextNl + 1;
      buf += src.slice(i, endIdx);
      i = endIdx;
      continue;
    }

    // Check for fenced code block start at beginning of line
    if (atLineStart) {
      let j = i;
      while (j < src.length && src[j] === ' ' && j - i < 3) j++;
      if (src[j] === '`' || src[j] === '~') {
        const ch = src[j];
        let k = j;
        while (k < src.length && src[k] === ch) k++;
        if (k - j >= 3) {
          let lineEnd = src.indexOf('\n', k);
          if (lineEnd === -1) lineEnd = src.length;
          const info = src.slice(k, lineEnd);
          // CommonMark: backtick fence info string cannot contain backticks
          if (ch !== '`' || !info.includes('`')) {
            flush(false);
            const endIdx = lineEnd < src.length ? lineEnd + 1 : lineEnd;
            buf = src.slice(i, endIdx);
            inFence = true;
            fenceChar = ch;
            fenceLen = k - j;
            i = endIdx;
            continue;
          }
        }
      }
    }

    // Check for inline code span (`...`)
    if (src[i] === '`') {
      let tickEnd = i;
      while (tickEnd < src.length && src[tickEnd] === '`') tickEnd++;
      const tickCount = tickEnd - i;
      const delim = '`'.repeat(tickCount);

      let searchPos = tickEnd;
      let closeIdx = -1;
      while (searchPos < src.length) {
        const found = src.indexOf(delim, searchPos);
        if (found === -1) break;
        const beforeOk = found === 0 || src[found - 1] !== '`';
        const afterOk = found + tickCount >= src.length || src[found + tickCount] !== '`';
        if (beforeOk && afterOk) {
          closeIdx = found;
          break;
        }
        searchPos = found + 1;
      }

      if (closeIdx !== -1) {
        const spanText = src.slice(i, closeIdx + tickCount);
        // Only isolate inline code spans that actually contain `file://`, so markdown links
        // with backticked labels like `[`cards.ts`](file:///...)` stay intact for matching.
        if (spanText.includes('file://')) {
          flush(false);
          segments.push({ isCode: true, text: spanText });
        } else {
          buf += spanText;
        }
        i = closeIdx + tickCount;
        continue;
      }

      buf += delim;
      i = tickEnd;
      continue;
    }

    buf += src[i];
    i++;
  }

  flush(inFence);
  return segments;
}

export function parseLocalFileLinkTarget(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!/^file:\/\//i.test(str)) return null;

  const hashIdx = str.indexOf('#');
  const fragment = hashIdx >= 0 ? str.slice(hashIdx + 1) : '';
  const beforeHash = hashIdx >= 0 ? str.slice(0, hashIdx) : str;
  const queryIdx = beforeHash.indexOf('?');
  const baseUrl = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;

  let localPath;
  try {
    localPath = fileURLToPath(baseUrl);
  } catch {
    return null;
  }

  const absPath = resolve(localPath);
  const ext = extname(absPath).toLowerCase();
  const sensitive = isSensitiveFileLinkPath(absPath);
  const uploadable = !sensitive && UPLOADABLE_FILE_LINK_EXTS.has(ext);

  let lineRef = '';
  const lineMatch = fragment.match(/^L?(\d+(?:-L?\d+)?)$/i);
  if (lineMatch) {
    lineRef = `L${lineMatch[1].replace(/^L/i, '')}`;
  }

  return {
    rawUrl: str,
    absPath,
    ext,
    lineRef,
    sensitive,
    uploadable,
  };
}

function stripOuterBackticks(label) {
  const trimmed = String(label || '').trim();
  if (trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function wrapInlineCode(text) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  if (clean.includes('`')) {
    return `\`\` ${clean} \`\``;
  }
  return `\`${clean}\``;
}

export function formatDowngradedFileLink(label, parsedTarget) {
  const cleanLabel = stripOuterBackticks(label) || 'file';
  const lineRef = parsedTarget?.lineRef || '';
  if (lineRef && !/(?::\d+|#L\d+|\bL\d+(?:-L?\d+)?\b)/i.test(cleanLabel)) {
    return wrapInlineCode(`${cleanLabel}#${lineRef}`);
  }
  return wrapInlineCode(cleanLabel);
}

export function formatKylonPreviewLink(label, { workspaceId, roomId, fileId, lineRef = '' }) {
  const cleanLabel = (stripOuterBackticks(label) || 'file').replace(/\]/g, '\\]');
  const href = `/preview/workspaces/${workspaceId}/files/${fileId}?room=${roomId}`;
  if (lineRef && !/(?::\d+|#L\d+|\bL\d+(?:-L?\d+)?\b)/i.test(cleanLabel)) {
    return `[${cleanLabel}](${href}) (${lineRef})`;
  }
  return `[${cleanLabel}](${href})`;
}

/**
 * Synchronously inspect markdown text for non-code `file://` links.
 */
export function inspectLocalFileLinks(text) {
  const src = String(text || '');
  if (!src.includes('file://')) {
    return { totalCount: 0, uploadableCount: 0, uploadablePaths: [] };
  }

  let totalCount = 0;
  const uploadableSet = new Set();
  const segments = splitMarkdownCodeSegments(src);

  for (const seg of segments) {
    if (seg.isCode || !seg.text.includes('file://')) continue;
    FILE_LINK_RE.lastIndex = 0;
    let m;
    while ((m = FILE_LINK_RE.exec(seg.text)) !== null) {
      totalCount++;
      const parsed = parseLocalFileLinkTarget(m[3]);
      if (parsed?.uploadable) {
        uploadableSet.add(parsed.absPath);
      }
    }
  }

  return {
    totalCount,
    uploadableCount: uploadableSet.size,
    uploadablePaths: [...uploadableSet],
  };
}

/**
 * Synchronously downgrade all non-code `file://` links into clean inline code
 * (used as a fallback when no Kylon upload context is available).
 */
export function downgradeLocalFileLinks(text) {
  const src = String(text || '');
  if (!src.includes('file://')) return src;

  const segments = splitMarkdownCodeSegments(src);
  return segments
    .map((seg) => {
      if (seg.isCode || !seg.text.includes('file://')) return seg.text;
      return seg.text.replace(FILE_LINK_RE, (_full, _bang, label, rawUrl) => {
        const parsed = parseLocalFileLinkTarget(rawUrl);
        return formatDowngradedFileLink(label, parsed);
      });
    })
    .join('');
}

/**
 * Rewrite non-code local `file://` markdown links before delivering Chief output to Kylon:
 * - Non-sensitive readable documents/reports/images/media up to `maxBytes` (capped at `maxUploads`
 *   unique files per message) are uploaded to the current Kylon room and rewritten in-place to
 *   canonical Kylon preview links (`/preview/workspaces/{workspaceId}/files/{fileId}?room={roomId}`).
 * - Source code files, line links to code, sensitive paths, missing/oversized files, or overflow
 *   items are cleanly downgraded to inline code (never leaving dead `file://` links on mobile).
 */
export async function rewriteLocalFileLinks({
  text,
  ctx,
  kylonBin = process.env.KYLON_BIN || 'kylon',
  exec,
  uploadFilesFn = uploadLocalFiles,
  statFn = stat,
  preUploadedByPath = null,
  maxUploads = MAX_AUTO_FILE_LINK_UPLOADS,
  maxBytes = MAX_AUTO_FILE_LINK_BYTES,
  logger = () => {},
} = {}) {
  const src = String(text || '');
  if (!src || !src.includes('file://')) {
    return {
      text: src,
      uploadedIds: [],
      uploadedByPath: {},
      rewrittenCount: 0,
      downgradedCount: 0,
    };
  }

  const segments = splitMarkdownCodeSegments(src);
  const canUpload = Boolean(ctx?.workspaceId && ctx?.roomId);

  const fileIdByPath = new Map();
  if (preUploadedByPath && typeof preUploadedByPath === 'object') {
    for (const [p, fid] of Object.entries(preUploadedByPath)) {
      if (p && fid) {
        fileIdByPath.set(resolve(p), String(fid));
      }
    }
  }

  let hasAnyMatch = false;
  const candidatePaths = [];
  const seenCandidates = new Set();

  for (const seg of segments) {
    if (seg.isCode || !seg.text.includes('file://')) continue;
    FILE_LINK_RE.lastIndex = 0;
    let m;
    while ((m = FILE_LINK_RE.exec(seg.text)) !== null) {
      hasAnyMatch = true;
      const parsed = parseLocalFileLinkTarget(m[3]);
      if (!parsed) continue;
      if (parsed.sensitive) {
        logger(`skipped auto-upload for sensitive file:// link: ${parsed.absPath}`);
        continue;
      }
      if (
        canUpload &&
        parsed.uploadable &&
        !fileIdByPath.has(parsed.absPath) &&
        !seenCandidates.has(parsed.absPath)
      ) {
        seenCandidates.add(parsed.absPath);
        candidatePaths.push(parsed.absPath);
      }
    }
  }

  if (!hasAnyMatch) {
    return {
      text: src,
      uploadedIds: [],
      uploadedByPath: {},
      rewrittenCount: 0,
      downgradedCount: 0,
    };
  }

  const toUpload = [];
  if (canUpload && candidatePaths.length > 0 && maxUploads > 0) {
    for (const absPath of candidatePaths) {
      if (toUpload.length >= maxUploads) break;
      try {
        const info = await statFn(absPath);
        if (!info?.isFile?.()) continue;
        if (typeof info.size === 'number' && (info.size <= 0 || info.size > maxBytes)) {
          logger(`skipped auto-upload for file:// link (size=${info.size}): ${absPath}`);
          continue;
        }
        toUpload.push(absPath);
      } catch {
        // Missing or unreadable file — will cleanly downgrade to inline code
      }
    }
  }

  const newlyUploadedIds = [];
  const newlyUploadedByPath = {};

  if (toUpload.length > 0 && typeof uploadFilesFn === 'function') {
    try {
      const uploadOpts = {
        paths: toUpload,
        ctx,
        kylonBin,
        logger,
        statFn,
      };
      if (exec) uploadOpts.exec = exec;
      const res = await uploadFilesFn(uploadOpts);
      if (res?.uploadedByPath && typeof res.uploadedByPath === 'object') {
        for (const [p, fid] of Object.entries(res.uploadedByPath)) {
          if (!p || !fid) continue;
          const norm = resolve(p);
          fileIdByPath.set(norm, String(fid));
          newlyUploadedByPath[norm] = String(fid);
          newlyUploadedIds.push(String(fid));
        }
      } else if (Array.isArray(res?.uploadedIds) && res.uploadedIds.length === toUpload.length) {
        for (let i = 0; i < toUpload.length; i++) {
          const fid = String(res.uploadedIds[i] || '').trim();
          if (!fid) continue;
          fileIdByPath.set(toUpload[i], fid);
          newlyUploadedByPath[toUpload[i]] = fid;
          newlyUploadedIds.push(fid);
        }
      }
    } catch (err) {
      logger(`auto-upload for file:// links failed: ${err.message}`);
    }
  }

  let rewrittenCount = 0;
  let downgradedCount = 0;

  const rewrittenText = segments
    .map((seg) => {
      if (seg.isCode || !seg.text.includes('file://')) return seg.text;
      return seg.text.replace(FILE_LINK_RE, (_full, _bang, label, rawUrl) => {
        const parsed = parseLocalFileLinkTarget(rawUrl);
        if (canUpload && parsed?.absPath && !parsed.sensitive && fileIdByPath.has(parsed.absPath)) {
          rewrittenCount++;
          return formatKylonPreviewLink(label, {
            workspaceId: ctx.workspaceId,
            roomId: ctx.roomId,
            fileId: fileIdByPath.get(parsed.absPath),
            lineRef: parsed.lineRef,
          });
        }
        downgradedCount++;
        return formatDowngradedFileLink(label, parsed);
      });
    })
    .join('');

  if (rewrittenCount > 0 || downgradedCount > 0) {
    logger(
      `rewrote local file:// links: uploaded=${newlyUploadedIds.length} previewLinks=${rewrittenCount} downgraded=${downgradedCount}`
    );
  }

  return {
    text: rewrittenText,
    uploadedIds: newlyUploadedIds,
    uploadedByPath: newlyUploadedByPath,
    rewrittenCount,
    downgradedCount,
  };
}
