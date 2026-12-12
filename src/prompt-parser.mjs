/**
 * Extract plain text from ACP v1 PromptRequest `prompt` ContentBlock array.
 */
export function flattenPromptBlocks(promptBlocks) {
  if (!Array.isArray(promptBlocks)) {
    return typeof promptBlocks === 'string' ? promptBlocks : '';
  }
  const parts = [];
  for (const block of promptBlocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'resource' && block.resource?.text) {
      parts.push(block.resource.text);
    } else if (block.type === 'resource_link' && block.uri) {
      parts.push(`[Resource: ${block.name || block.uri}](${block.uri})`);
    }
  }
  return parts.join('\n').trim();
}

/**
 * Parse Kylon's `[Current Message Attachments]` block (when the user uploaded images/videos/files).
 */
export function parseInboundAttachments(rawPrompt) {
  const fullText = String(rawPrompt || '');
  const attIdx = fullText.lastIndexOf('[Current Message Attachments]');
  if (attIdx === -1) return [];

  const afterAtt = fullText.slice(attIdx + '[Current Message Attachments]'.length);
  // Stop at the next top-level bracketed section ([Coordination Updates], [User Request], etc.)
  const nextSection = afterAtt.search(/\n\[[A-Z][^\r\n\]]+\]/);
  const block = nextSection !== -1 ? afterAtt.slice(0, nextSection) : afterAtt;

  const listIdx = block.indexOf('Listed attachments:');
  if (listIdx === -1) return [];

  const listSection = block.slice(listIdx + 'Listed attachments:'.length);
  const attachments = [];
  let current = null;

  for (const rawLine of listSection.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const itemMatch = line.match(/^-\s+(.+?)\s*$/);
    if (itemMatch) {
      if (current?.fileId) attachments.push(current);
      current = {
        name: itemMatch[1].trim(),
        fileId: null,
        mimeType: '',
        sizeBytes: null,
        dimensions: '',
      };
      continue;
    }
    if (!current) continue;
    const kv = line.match(/^\s+([a-z_]+)\s*:\s*(.+?)\s*$/i);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    if (key === 'file_id') current.fileId = val;
    else if (key === 'mime_type') current.mimeType = val;
    else if (key === 'size_bytes') current.sizeBytes = Number(val) || null;
    else if (key === 'dimensions') current.dimensions = val;
  }
  if (current?.fileId) attachments.push(current);
  return attachments;
}

/**
 * Parse Kylon's assignment context and user request from an incoming ACP prompt.
 * Falls back gracefully to plain-text prompts (for direct ACP test clients).
 */
export function parseIncomingPrompt(rawPrompt) {
  const fullText = String(rawPrompt || '').trim();

  const ctxIdx = fullText.lastIndexOf('[Current Assignment Context]');
  const reqIdx = fullText.lastIndexOf('[User Request]');
  const isKylonEnvelope = Boolean(ctxIdx !== -1 && reqIdx !== -1 && reqIdx > ctxIdx);

  // Scope ID extraction strictly to [Current Assignment Context] so earlier sections like
  // "## Room Snapshot\n- Room: coding-room" never shadow the real room ID.
  const ctxSection = ctxIdx !== -1
    ? fullText.slice(ctxIdx, reqIdx > ctxIdx ? reqIdx : undefined)
    : fullText;

  const workspaceMatch =
    ctxSection.match(/^-\s*Workspace:\s*([A-Za-z0-9_-]+)/m) ||
    ctxSection.match(/--scope-workspace\s+([A-Za-z0-9_-]+)/);
  const roomMatch =
    ctxSection.match(/^-\s*Room:\s*([A-Za-z0-9_-]+)/m) ||
    ctxSection.match(/--scope-room\s+([A-Za-z0-9_-]+)/);
  const threadMatch =
    ctxSection.match(/^-\s*(?:Thread(?:\s+root)?|Root\s+message):\s*([A-Za-z0-9_-]+)/mi) ||
    ctxSection.match(/--root\s+([A-Za-z0-9_-]+)/);
  const triggerMatch =
    ctxSection.match(/^-\s*Trigger\s+message:\s*([A-Za-z0-9_-]+)/mi) ||
    ctxSection.match(/^-\s*Message(?:\s+id)?:\s*([A-Za-z0-9_-]+)/mi);
  const ctxKeys = [...ctxSection.matchAll(/^-\s*([^:\r\n]+):/gm)].map((m) => m[1].trim());
  const attachments = isKylonEnvelope ? parseInboundAttachments(ctxSection) : [];

  const snapshotIdx = fullText.lastIndexOf('## Room Snapshot');
  const roomNameMatch = snapshotIdx !== -1
    ? fullText.slice(snapshotIdx, ctxIdx > snapshotIdx ? ctxIdx : undefined).match(/^-\s*Room:\s*([^\r\n]+)/m)
    : null;

  let authorName = null;
  let authorType = 'human';
  let authorId = null;
  let userText = fullText;

  if (isKylonEnvelope) {
    let reqSection = fullText.slice(reqIdx + '[User Request]'.length).trim();

    // Strip trailing XML metadata tags if present
    reqSection = reqSection.replace(/<ADDITIONAL_METADATA>[\s\S]*$/m, '').trim();
    reqSection = reqSection.replace(/<\/USER_REQUEST>[\s\S]*$/m, '').trim();

    const lines = reqSection.split('\n');
    if (lines[0] && lines[0].startsWith('Author:')) {
      const authorLine = lines[0].slice('Author:'.length).trim();
      lines.shift();

      if (/^Kylon,\s*not a person/i.test(authorLine)) {
        authorName = 'Kylon';
        authorType = 'system';
      } else {
        const m = authorLine.match(/^(.+?)\s*\((human|agent|system)(?:,\s*`?([^`),\s]+)`?)?/i);
        if (m) {
          authorName = m[1].trim();
          authorType = m[2].toLowerCase();
          authorId = m[3] || null;
        } else {
          authorName = authorLine;
        }
      }
    } else {
      // Kylon envelopes without an Author header are internal system/coordination wakeups, not humans
      authorName = 'Kylon';
      authorType = 'system';
    }

    userText = lines.join('\n').trim();
  }

  return {
    isKylonEnvelope,
    workspaceId: workspaceMatch ? workspaceMatch[1] : (!isKylonEnvelope ? process.env.KYLON_WORKSPACE_ID || null : null),
    roomId: roomMatch ? roomMatch[1] : (!isKylonEnvelope ? process.env.KYLON_ROOM_ID || null : null),
    roomName: roomNameMatch ? roomNameMatch[1].trim() : null,
    threadRootId: threadMatch ? threadMatch[1] : null,
    triggerMessageId: triggerMatch ? triggerMatch[1] : null,
    ctxKeys,
    authorName,
    authorType,
    authorId,
    userText,
    attachments,
  };
}

/**
 * Strip leading @mention prefixes (e.g. "@Coding Chief !status" -> "!status")
 * so shortcuts and prompts work identically whether @mentioned in a room or sent in a DM.
 */
export function stripLeadingMentions(text, configuredMentions = []) {
  let out = String(text || '').trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const mention of configuredMentions) {
      if (!mention) continue;
      const lower = out.toLowerCase();
      const target = mention.toLowerCase();
      if (lower.startsWith(target)) {
        const nextChar = out[mention.length];
        if (nextChar === undefined || /[\s,，:：]/.test(nextChar)) {
          out = out.slice(mention.length).replace(/^[\s,，:：]+/, '').trim();
          changed = true;
          break;
        }
      }
    }
    if (!changed) {
      // Also strip a single leading @token (e.g. "@agent_id" or "@Chief") when followed by a shortcut or prompt
      const m = out.match(/^@[A-Za-z0-9_.-]+[\s,，:：]+([\s\S]+)$/);
      if (m) {
        out = m[1].trim();
        changed = true;
      }
    }
  }
  return out;
}
