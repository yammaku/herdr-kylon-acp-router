import { stat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|p8|jks|keystore)$/i,
  /^(id_rsa|id_ed25519|id_ecdsa|credentials\.json|\.netrc|\.npmrc)$/i,
];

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

export function isSensitiveFilePath(filePath) {
  const base = basename(String(filePath || ''));
  return SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(base));
}

const NEW_DIRECTIVE_RE = /^\s*(?:[-*]\s*)?KYLON_(?:ATTACH|HTML|CARD(?:_BEGIN|_END)?)\b/i;

/**
 * Determine whether `nextLine` is a terminal column-wrap continuation of a local file path
 * (e.g. `.../evidence/pts-wall-` wrapped onto `pro/a77951495/attachments/shot.png`).
 */
export function isWrappedPathContinuation(currentPath, nextLine) {
  const cur = String(currentPath || '').trim();
  const next = String(nextLine || '').trim();
  if (!cur || !next) return false;
  if (NEW_DIRECTIVE_RE.test(next)) return false;
  if (/^(?:[-*•●○▸]|\d+[.)]|```|\{|\[)/.test(next)) return false;
  // Already looks like a complete path ending in a common file extension and doesn't end with `-` or `/`
  if (/\.[A-Za-z0-9]{2,5}[`"']?$/.test(cur) && !/[-/]$/.test(cur)) return false;
  // Continuation of a wrapped Unix/macOS path has no whitespace (unless trailing quote/backtick)
  if (!/^[A-Za-z0-9._/@%+\-~()]+[`"']?$/.test(next)) return false;
  // Only join if current looks like an absolute or tilde/relative path
  return /^(?:[`"']?)(?:\/|~\/|\.\.?\/)/.test(cur);
}

/**
 * Extract `KYLON_ATTACH: <local path>` directives from Chief's reply text.
 * Joins paths soft-wrapped across lines by narrow terminal widths, and removes
 * those directive lines from visible chat text.
 */
export function extractAttachmentDirectives(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const keptLines = [];
  const rawPaths = [];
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
    const m = line.match(/^\s*(?:[-*]\s*)?KYLON_ATTACH\s*[:：]\s*(.+?)\s*$/i);
    if (m) {
      let p = m[1].trim();
      while (i + 1 < lines.length && isWrappedPathContinuation(p, lines[i + 1])) {
        p += lines[i + 1].trim();
        i++;
      }
      // Strip matching quotes or backticks around path
      if (
        (p.startsWith('`') && p.endsWith('`')) ||
        (p.startsWith('"') && p.endsWith('"')) ||
        (p.startsWith("'") && p.endsWith("'"))
      ) {
        p = p.slice(1, -1).trim();
      }
      if (p) rawPaths.push(p);
    } else {
      keptLines.push(line);
    }
  }

  const uniquePaths = [...new Set(rawPaths)].slice(0, 10);
  const cleanedText = keptLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanedText, paths: uniquePaths };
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
      if (typeof direct === 'string' && direct.trim()) {
        return direct.trim();
      }
    } catch {
      // Fall through to regex extraction
    }
  }
  const linkMatch = output.match(/\/files\/([A-Za-z0-9_-]+)/);
  if (linkMatch) return linkMatch[1];
  const idMatch = output.match(/\bfile[_ ]?id[:=\s]+([A-Za-z0-9_-]+)/i);
  if (idMatch) return idMatch[1];
  return null;
}

function sanitizeFileName(name) {
  return String(name || 'attachment')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_');
}

/**
 * Upload validated local files to a Kylon room and return their uploaded workspace file IDs
 * without attaching them to a live gateway reply (used by both live turns and async deliveries).
 */
export async function uploadLocalFiles({
  paths,
  ctx,
  kylonBin = process.env.KYLON_BIN || 'kylon',
  logger = () => {},
  exec = runExec,
  statFn = stat,
} = {}) {
  if (!Array.isArray(paths) || paths.length === 0) {
    return { uploadedIds: [], uploadedByPath: {}, warnings: [] };
  }
  if (!ctx?.workspaceId || !ctx?.roomId) {
    return { uploadedIds: [], uploadedByPath: {}, warnings: ['缺少房间上下文，跳过附件上传。'] };
  }

  const uploadedIds = [];
  const uploadedByPath = {};
  const warnings = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const seenBaseNames = new Set();

  for (const rawPath of paths.slice(0, 10)) {
    const absPath = resolve(rawPath);
    if (isSensitiveFilePath(absPath)) {
      const msg = `已拦截敏感文件附件：\`${basename(absPath)}\``;
      logger(msg);
      warnings.push(msg);
      continue;
    }

    try {
      const info = await statFn(absPath);
      if (!info.isFile()) {
        warnings.push(`附件路径不是普通文件：\`${rawPath}\``);
        continue;
      }
    } catch {
      warnings.push(`未找到本地附件：\`${rawPath}\``);
      continue;
    }

    const safeName = sanitizeFileName(basename(absPath));
    let destName = `${stamp}-${safeName}`;
    if (seenBaseNames.has(safeName)) {
      destName = `${stamp}-${uploadedIds.length + 1}-${safeName}`;
    }
    seenBaseNames.add(safeName);
    const dest = `/workspace/channels/${ctx.roomId}/chief-attachments/${destName}`;

    try {
      const out = await exec(kylonBin, [
        'workspace',
        'file',
        'upload',
        '--source',
        absPath,
        '--dest',
        dest,
        '--scope-workspace',
        ctx.workspaceId,
        '--scope-room',
        ctx.roomId,
        '--json',
      ]);
      const fileId = parseUploadedFileId(out);
      if (!fileId) {
        warnings.push(`文件上传成功但未解析到 fileId：\`${basename(absPath)}\``);
        continue;
      }
      uploadedIds.push(fileId);
      uploadedByPath[absPath] = fileId;
      logger(`uploaded attachment ${absPath} -> ${fileId}`);
    } catch (err) {
      logger(`upload failed for ${absPath}: ${err.message}`);
      warnings.push(`附件上传失败（\`${basename(absPath)}\`）：${err.message}`);
    }
  }

  return { uploadedIds, uploadedByPath, warnings };
}

/**
 * Upload validated local files to the current Kylon room and attach them to the active reply.
 */
export async function uploadAndAttachFiles({
  paths,
  ctx,
  kylonBin = process.env.KYLON_BIN || 'kylon',
  logger = () => {},
  exec = runExec,
  statFn = stat,
} = {}) {
  const { uploadedIds, uploadedByPath, warnings } = await uploadLocalFiles({
    paths,
    ctx,
    kylonBin,
    logger,
    exec,
    statFn,
  });

  if (uploadedIds.length > 0) {
    const attachArgs = ['gateway', 'attach'];
    for (const id of uploadedIds) {
      attachArgs.push('--file', id);
    }
    try {
      await exec(kylonBin, attachArgs, { timeoutMs: 20000 });
      logger(`gateway attach ok count=${uploadedIds.length}`);
    } catch (err) {
      logger(`gateway attach failed: ${err.message}`);
      warnings.push(`附件挂载失败：${err.message}`);
      return { attachedIds: [], uploadedByPath, warnings };
    }
  }

  return { attachedIds: uploadedIds, uploadedByPath, warnings };
}

/**
 * Download inbound Kylon attachments from a human message and stage them beside the
 * target herdr-core terminal via `hc put --json` so the Chief can inspect images,
 * videos, PDFs, or code files directly with local read tools.
 */
export async function downloadAndStageInboundAttachments({
  attachments = [],
  target,
  ctx,
  kylonBin = process.env.KYLON_BIN || 'kylon',
  hc,
  logger = () => {},
  exec = runExec,
} = {}) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { staged: [], warnings: [] };
  }
  if (!ctx?.workspaceId || !ctx?.roomId) {
    return { staged: [], warnings: ['缺少房间上下文，跳过下载随消息附带的 Kylon 文件。'] };
  }

  const staged = [];
  const warnings = [];

  for (const att of attachments.slice(0, 10)) {
    if (!att?.fileId) continue;
    let tmpDir = '';
    try {
      tmpDir = await mkdtemp(join(tmpdir(), 'herdr-inbound-'));
      await exec(kylonBin, [
        'workspace',
        'file',
        'download',
        '--file',
        att.fileId,
        '--dir',
        tmpDir,
        '--scope-workspace',
        ctx.workspaceId,
        '--scope-room',
        ctx.roomId,
      ]);

      const entries = await readdir(tmpDir);
      const firstFile = entries.find((e) => !e.startsWith('.')) || entries[0];
      if (!firstFile) {
        warnings.push(`附件 \`${att.name || att.fileId}\` 下载后目录为空。`);
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        continue;
      }

      const localPath = join(tmpDir, firstFile);
      let finalPath = localPath;
      let shouldRemoveTmp = false;

      if (target && typeof hc?.put === 'function') {
        try {
          const putRes = await hc.put(target, localPath);
          if (putRes?.path) {
            finalPath = putRes.path;
            shouldRemoveTmp = true;
          }
        } catch (err) {
          logger(`hc put warning for ${att.name || firstFile}: ${err.message}`);
          // Keep tmpDir intact as fallback local path so Chief can still read it on the same machine
        }
      }

      if (shouldRemoveTmp) {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }

      staged.push({
        name: att.name || firstFile,
        fileId: att.fileId,
        mimeType: att.mimeType || '',
        dimensions: att.dimensions || '',
        path: finalPath,
      });
      logger(`staged inbound attachment ${att.name || firstFile} (${att.fileId}) -> ${finalPath}`);
    } catch (err) {
      logger(`inbound attachment download failed for ${att.fileId}: ${err.message}`);
      warnings.push(`附件 \`${att.name || att.fileId}\` 转入终端失败：${err.message}`);
      if (tmpDir) {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  return { staged, warnings };
}

/**
 * Append staged local attachment paths to the prompt sent to the local Chief.
 */
export function appendInboundAttachmentsNote(userText, staged = []) {
  const base = String(userText || '').trim();
  if (!Array.isArray(staged) || staged.length === 0) return base;

  const lines = [
    `[用户随本条消息附带了 ${staged.length} 个文件，已下载并放到本机终端目录，可直接用文件读取工具查看：]`,
    ...staged.map((item) => {
      const meta = [item.mimeType, item.dimensions].filter(Boolean).join(', ');
      return `- ${item.name}${meta ? ` (${meta})` : ''}: ${item.path}`;
    }),
  ];

  const promptPrefix = base || '请查看我随本条消息附带的文件。';
  return `${promptPrefix}\n${lines.join('\n')}`;
}
