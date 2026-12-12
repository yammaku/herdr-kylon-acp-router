import { execFile } from 'node:child_process';

function defaultExec(bin, args, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || stdout || err.message || `${bin} ${args.join(' ')} failed`).trim()));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

export function formatThreadLink({ workspaceId, roomId, threadRootId, label }) {
  const safeLabel = label || threadRootId;
  if (!workspaceId || !roomId || !threadRootId) return `\`${safeLabel}\``;
  return `[${safeLabel}](/workspaces/${workspaceId}/rooms/${roomId}/threads/${threadRootId})`;
}

export function extractThreadRootIdFromOutput(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const id =
      parsed?.details?.rootMessageId ||
      parsed?.details?.root_message_id ||
      parsed?.details?.threadRootId ||
      parsed?.details?.thread_root_id ||
      parsed?.details?.rootId ||
      parsed?.details?.messageId ||
      parsed?.details?.id ||
      parsed?.rootMessageId ||
      parsed?.root_message_id ||
      parsed?.threadRootId ||
      parsed?.messageId ||
      parsed?.id ||
      null;
    if (typeof id === 'string' && id.trim()) return id.trim();
  } catch {
    // Fall back to regex parsing on text output
  }
  const linkMatch = raw.match(/\/threads\/([A-Za-z0-9_-]{6,64})/);
  if (linkMatch) return linkMatch[1];
  const fieldMatch = raw.match(/(?:root(?:_message)?_id|rootMessageId|thread_root_id|message_id)\s*[:=]\s*["']?([A-Za-z0-9_-]{6,64})["']?/i);
  if (fieldMatch) return fieldMatch[1];
  return null;
}

export function createKylonThreadsClient({ kylonBin = 'kylon', exec = defaultExec, logger = () => {} } = {}) {
  return {
    async createSessionThread({
      workspaceId,
      roomId,
      target,
      title,
      agentName,
      cwd,
      fromTarget,
      fromThreadRootId,
      participants = [],
    }) {
      if (!workspaceId || !roomId) {
        throw new Error('Missing workspaceId or roomId for thread creation');
      }
      const displayTitle = title || target;
      const metaParts = [];
      if (agentName) metaParts.push(agentName);
      if (cwd) metaParts.push(cwd);

      const lines = [`会话 \`${target}\` 专属线程${metaParts.length ? `（${metaParts.join(' · ')}）` : ''}。`];
      if (fromTarget) {
        const fromLink = fromThreadRootId
          ? formatThreadLink({ workspaceId, roomId, threadRootId: fromThreadRootId, label: fromTarget })
          : `\`${fromTarget}\``;
        lines.push(`交接自 ${fromLink}。直接在本线程回复即可与 \`${target}\` 1:1 对话。`);
      } else {
        lines.push(`直接在本线程回复即可与 \`${target}\` 1:1 对话。`);
      }

      const args = [
        'workspace',
        'thread',
        'create',
        '--scope-workspace',
        workspaceId,
        '--scope-room',
        roomId,
        '--text',
        lines.join('\n'),
        '--json',
      ];
      const validParticipants = participants.filter(Boolean);
      if (validParticipants.length > 0) {
        args.push('--participants', validParticipants.join(','));
      }

      const out = await exec(kylonBin, args);
      const threadRootId = extractThreadRootIdFromOutput(out);
      if (!threadRootId) {
        throw new Error(`Unable to parse created thread root id from kylon output: ${out.slice(0, 200)}`);
      }

      if (displayTitle) {
        try {
          await this.renameThread({ workspaceId, roomId, threadRootId, title: displayTitle });
        } catch (err) {
          logger(`thread rename warning for ${threadRootId}: ${err.message}`);
        }
      }

      return { threadRootId, title: displayTitle };
    },

    async renameThread({ workspaceId, roomId, threadRootId, title }) {
      if (!workspaceId || !roomId || !threadRootId || !title) return;
      await exec(kylonBin, [
        'workspace',
        'thread',
        'rename',
        '--scope-workspace',
        workspaceId,
        '--scope-room',
        roomId,
        '--root',
        threadRootId,
        '--title',
        title,
      ]);
    },

    async postThreadNote({ workspaceId, roomId, threadRootId, text }) {
      if (!workspaceId || !roomId || !threadRootId || !text) return;
      await exec(kylonBin, [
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
        text,
      ]);
    },
  };
}
