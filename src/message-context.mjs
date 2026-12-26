import { execFile } from 'node:child_process';

function runKylon(bin, args, { timeoutMs = 6000 } = {}) {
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

function parseTrailingJson(output) {
  const text = String(output || '');
  const idx = text.indexOf('{');
  if (idx === -1) return null;
  try {
    return JSON.parse(text.slice(idx));
  } catch {
    return null;
  }
}

function clampText(text, maxLen = 600) {
  const s = String(text || '').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function collapseWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function artifactKindLabel(kind) {
  const k = String(kind || '').toLowerCase();
  if (k === 'message') return '消息';
  if (k === 'file') return '文件';
  if (k === 'app') return 'App';
  if (k === 'card') return '卡片';
  return k || '对象';
}

function summarizeAnchor(anchor) {
  if (!anchor || typeof anchor !== 'object') return { exact: '', context: '', location: '' };

  const textAnchor = anchor.text && typeof anchor.text === 'object' ? anchor.text : null;
  const exact = clampText(textAnchor?.exact || anchor.quote || '', 600);
  let context = '';

  // When the highlighted passage is very short (e.g. a number or label), add brief
  // surrounding prefix/suffix context so the local Chief can disambiguate it unambiguously.
  if (exact && exact.length < 30 && textAnchor && (textAnchor.prefix || textAnchor.suffix)) {
    const rawPre = collapseWhitespace(textAnchor.prefix || '');
    const rawSuf = collapseWhitespace(textAnchor.suffix || '');
    const pre = rawPre.length > 60 ? `…${rawPre.slice(-60)}` : rawPre;
    const suf = rawSuf.length > 60 ? `${rawSuf.slice(0, 60)}…` : rawSuf;
    if (pre || suf) {
      context = `${pre}【${exact}】${suf}`;
    }
  }

  const locParts = [];
  const filePath = anchor.path || anchor.file;
  if (filePath) locParts.push(String(filePath));
  if (anchor.lines && typeof anchor.lines === 'object') {
    const start = anchor.lines.start ?? anchor.lines.from;
    const end = anchor.lines.end ?? anchor.lines.to;
    if (start !== undefined && end !== undefined && end !== start) {
      locParts.push(`L${start}-L${end}`);
    } else if (start !== undefined) {
      locParts.push(`L${start}`);
    }
  } else if (anchor.line !== undefined) {
    locParts.push(`L${anchor.line}`);
  }
  const page = anchor.page ?? anchor.pageNumber;
  if (page !== undefined && page !== null) {
    locParts.push(`第 ${page} 页`);
  }
  if (anchor.label) locParts.push(String(anchor.label));
  else if (anchor.selector) locParts.push(String(anchor.selector));

  return {
    exact,
    context,
    location: locParts.join(' · '),
  };
}

/**
 * Extract normalized Kylon native annotations (`artifactComments`) from a message payload.
 */
export function extractAnnotationsFromMessage(message) {
  const ac = message?.artifactComments;
  const rawComments = Array.isArray(ac?.comments) ? ac.comments : [];
  if (rawComments.length === 0) return [];

  const artifactMap = new Map();
  if (Array.isArray(ac?.artifacts)) {
    for (const art of ac.artifacts) {
      if (!art?.id) continue;
      artifactMap.set(`${art.kind || ''}:${art.id}`, art);
    }
  }

  const out = [];
  for (let i = 0; i < rawComments.length; i++) {
    const c = rawComments[i];
    if (!c || typeof c !== 'object') continue;
    const body = String(c.body || '').trim();
    const { exact, context, location } = summarizeAnchor(c.anchor);
    if (!body && !exact && !location) continue;

    const kind = c.artifact?.kind || '';
    const artifactId = c.artifact?.id || '';
    const artMeta = artifactMap.get(`${kind}:${artifactId}`);
    const artifactName = artMeta?.name ? String(artMeta.name).trim() : '';

    out.push({
      id: c.id ? String(c.id) : '',
      seq: Number(c.seq) || i + 1,
      kind,
      artifactId,
      artifactName,
      fileVersionNumber: c.artifact?.fileVersionNumber ?? null,
      exact,
      context,
      location,
      body,
      status: c.status || 'open',
    });
  }

  return out;
}

/**
 * Extract normalized inbound attachments from a message payload (fallback if ACP prompt omitted them).
 */
export function extractAttachmentsFromMessage(message) {
  const raw = Array.isArray(message?.attachments) ? message.attachments : [];
  const out = [];
  for (const att of raw) {
    const fileId = att?.fileId || att?.id;
    if (!fileId) continue;
    out.push({
      name: String(att.name || att.fileName || att.filename || fileId),
      fileId: String(fileId),
      mimeType: String(att.mimeType || att.contentType || ''),
      sizeBytes: Number(att.sizeBytes ?? att.size) || null,
      dimensions:
        att.width && att.height
          ? `${att.width}x${att.height}`
          : String(att.dimensions || ''),
    });
  }
  return out;
}

/**
 * Format Kylon native annotations into a clean, CLI-agnostic block for the local Chief.
 * Avoids leading `>` markers so TUI prompt echo stripping in `reply-extractor.mjs` never
 * mistakes quoted lines for terminal prompt lines.
 */
export function formatAnnotationsBlock(annotations = [], { standalone = false } = {}) {
  if (!Array.isArray(annotations) || annotations.length === 0) return '';

  const lines = [];
  if (standalone) {
    const first = annotations[0];
    const tagId = first.id ? ` #${first.id.slice(0, 6)}` : '';
    const firstPreview = collapseWhitespace(first.body || first.exact || '');
    const shortPreview = firstPreview.length > 32 ? `${firstPreview.slice(0, 32)}…` : firstPreview;
    lines.push(
      annotations.length === 1
        ? `[Kylon 批注${tagId}] ${shortPreview || '请回应以下批注：'}`
        : `[Kylon 批注 · 共 ${annotations.length} 条${tagId}] 请逐条回应以下批注：`
    );
  } else {
    lines.push(`[随本条消息附带的 Kylon 批注（共 ${annotations.length} 条）：]`);
  }

  for (let i = 0; i < annotations.length; i++) {
    const a = annotations[i];
    const kindLabel = artifactKindLabel(a.kind);
    const metaParts = [];
    if (a.artifactName) metaParts.push(a.artifactName);
    if (a.fileVersionNumber != null) metaParts.push(`v${a.fileVersionNumber}`);
    if (a.artifactId) metaParts.push(`id: ${a.artifactId}`);
    const targetDesc = metaParts.length > 0 ? `${kindLabel}（${metaParts.join('，')}）` : kindLabel;

    lines.push(`${i + 1}. 批注对象：${targetDesc}`);
    if (a.location) {
      lines.push(`   位置：${a.location}`);
    }
    if (a.exact) {
      lines.push(`   引用原文：「${a.exact}」`);
    }
    if (a.context) {
      lines.push(`   上下文：${a.context}`);
    }
    if (a.body) {
      lines.push(`   批注内容：${a.body}`);
    }
  }

  return lines.join('\n');
}

/**
 * Merge Kylon native annotations and/or quoted message context into the prompt forwarded
 * to the local Chief, preserving any leading `!now ` interrupt command prefix.
 */
export function appendInboundContextNote(
  userText,
  { annotations = [], promptAnnotations = null, quotedMessage = null } = {}
) {
  const base = String(userText || '').trim();
  const hasAnnotations = Array.isArray(annotations) && annotations.length > 0;
  const cleanPromptAnn = !hasAnnotations && promptAnnotations ? String(promptAnnotations).trim() : '';
  const cleanQuoted = quotedMessage ? String(quotedMessage).trim() : '';

  if (!hasAnnotations && !cleanPromptAnn && !cleanQuoted) return base;

  const extraBlocks = [];
  if (hasAnnotations) {
    extraBlocks.push(formatAnnotationsBlock(annotations, { standalone: !base }));
  } else if (cleanPromptAnn) {
    extraBlocks.push(
      base
        ? `[随本条消息附带的 Kylon 批注：]\n${cleanPromptAnn}`
        : `[Kylon 批注] 请回应以下批注：\n${cleanPromptAnn}`
    );
  }

  if (cleanQuoted) {
    const safeQuoted = cleanQuoted
      .split('\n')
      .map((l) => l.replace(/^\s*[>❯›]+\s?/, '  '))
      .join('\n');
    extraBlocks.push(
      base || hasAnnotations || cleanPromptAnn
        ? `[引用的原消息：]\n${safeQuoted}`
        : `[Kylon 引用消息]\n${safeQuoted}`
    );
  }

  if (!base) {
    return extraBlocks.join('\n\n');
  }
  return `${base}\n\n${extraBlocks.join('\n\n')}`;
}

async function fetchMessageViaRest({ workspaceId, roomId, messageId, fetchImpl = fetch, timeoutMs = 3000 }) {
  const apiBase = (
    process.env.P2_API_BASE ||
    process.env.KYLON_WORKSPACE_API_URL ||
    process.env.P2_API_URL ||
    ''
  ).replace(/\/+$/, '');
  const token = process.env.KYLON_API_TOKEN || '';
  if (!apiBase || !token || !workspaceId || !roomId || !messageId) {
    return { message: null, definitive: false, configured: false };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(
      `${apiBase}/workspaces/${workspaceId}/rooms/${roomId}/messages/${messageId}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: ctrl.signal,
      }
    );
    if (!resp.ok) {
      const definitive = resp.status === 400 || resp.status === 401 || resp.status === 403 || resp.status === 404;
      return { message: null, definitive, configured: true };
    }
    const json = await resp.json();
    const message = json?.message || json?.details?.message || json || null;
    return { message, definitive: true, configured: true };
  } catch {
    return { message: null, definitive: false, configured: true };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchMessageViaCli({ workspaceId, roomId, messageId, kylonBin, exec = runKylon }) {
  if (!workspaceId || !roomId || !messageId) return null;
  try {
    const out = await exec(kylonBin, [
      'workspace',
      'message',
      'get',
      '--message',
      messageId,
      '--json',
      '--scope-workspace',
      workspaceId,
      '--scope-room',
      roomId,
    ]);
    const parsed = parseTrailingJson(out);
    return parsed?.details?.message || parsed?.message || null;
  } catch {
    return null;
  }
}

/**
 * Fetch the authoritative Kylon trigger message (fast REST first, optional CLI fallback)
 * to recover native annotations (`artifactComments`) and any missing attachment metadata.
 */
export async function fetchInboundMessageContext({
  ctx,
  kylonBin = process.env.KYLON_BIN || 'kylon',
  feedback = null,
  allowResolveMissingId = false,
  allowCliFallback = false,
  fetchImpl = fetch,
  exec = runKylon,
  timeoutMs = 3000,
  logger = () => {},
} = {}) {
  if (!ctx?.workspaceId || !ctx?.roomId) {
    return { messageId: ctx?.triggerMessageId || null, annotations: [], attachments: [] };
  }

  let messageId = ctx.triggerMessageId || null;
  if (!messageId && allowResolveMissingId && typeof feedback?.ensureTriggerId === 'function') {
    try {
      const resolved = await feedback.ensureTriggerId(ctx, '');
      if (resolved?.triggerMessageId) {
        messageId = resolved.triggerMessageId;
      }
    } catch {
      // Ignore best-effort lookup failure
    }
  }

  if (!messageId) {
    return { messageId: null, annotations: [], attachments: [] };
  }

  const restRes = await fetchMessageViaRest({
    workspaceId: ctx.workspaceId,
    roomId: ctx.roomId,
    messageId,
    fetchImpl,
    timeoutMs,
  });

  let message = restRes.message;
  if (!message && allowCliFallback && !restRes.definitive) {
    message = await fetchMessageViaCli({
      workspaceId: ctx.workspaceId,
      roomId: ctx.roomId,
      messageId,
      kylonBin,
      exec,
    });
  }

  if (!message) {
    return { messageId, annotations: [], attachments: [] };
  }

  // If we fell back to resolving the latest human message because triggerMessageId was absent,
  // guard against accidentally picking up a stale unrelated message from much earlier.
  if (!ctx.triggerMessageId && allowResolveMissingId && message.sentAt) {
    const ageMs = Date.now() - Date.parse(message.sentAt);
    if (Number.isFinite(ageMs) && ageMs > 120_000) {
      logger(`inbound context fallback message ${messageId} too old (${Math.round(ageMs / 1000)}s), ignoring`);
      return { messageId: null, annotations: [], attachments: [] };
    }
  }

  const annotations = extractAnnotationsFromMessage(message);
  const attachments = extractAttachmentsFromMessage(message);
  if (annotations.length > 0) {
    logger(`loaded ${annotations.length} Kylon native annotation(s) from trigger message ${messageId}`);
  }
  return { messageId, annotations, attachments };
}
