import { upsertRoute, markRouteHandedOver } from './config.mjs';
import { formatThreadLink } from './kylon-threads.mjs';

const BIND_DIRECTIVE_RE =
  /\[bind:([A-Za-z0-9._-]{1,64}):([a-f0-9]{16,64})(?::from=([A-Za-z0-9._-]{1,64}))?\]/i;
const TITLE_DIRECTIVE_RE = /\[title:([^\r\n\]]{1,120})\]/i;

export function parseSessionBindDirective(text) {
  const raw = String(text || '');
  const m = raw.match(BIND_DIRECTIVE_RE);
  if (!m) return null;
  const titleMatch = raw.match(TITLE_DIRECTIVE_RE);
  return {
    target: m[1],
    nonce: m[2].toLowerCase(),
    fromTarget: m[3] || null,
    title: titleMatch ? titleMatch[1].trim() : m[1],
  };
}

/**
 * Cryptographically verify a Mac-initiated session-thread spawn directive (`[bind:<target>:<nonce>]`)
 * against the local herdr-core session's one-time `kylon_bind` label before touching routes.json.
 *
 * Returns null if no bind directive is present; otherwise `{ handled: true, silent?, text? }`.
 */
export async function tryHandleVerifiedSessionBind({
  rawPromptText,
  parsed,
  config,
  hc,
  threadsClient,
  logger = () => {},
}) {
  // Only inspect the current [User Request] body when parsing a Kylon envelope so
  // quoted [Thread Root] / [Recent Room Messages] carrying an already-consumed
  // [bind:<target>:<nonce>] never swallow follow-up human replies in the thread.
  const bindSourceText = parsed?.isKylonEnvelope ? parsed.userText || '' : rawPromptText;
  const directive = parseSessionBindDirective(bindSourceText);
  if (!directive) return null;

  const threadRootId = parsed.threadRootId || parsed.triggerMessageId;
  if (!parsed.roomId || !threadRootId) {
    logger(`Rejected session bind directive for ${directive.target}: missing roomId or threadRootId`);
    return { handled: true, silent: true };
  }

  let info;
  try {
    info = await hc.get(directive.target);
  } catch (err) {
    logger(`Rejected session bind for unknown hc target ${directive.target}: ${err.message}`);
    return { handled: true, silent: true };
  }

  const expectedNonce = String(info?.labels?.kylon_bind || '').trim().toLowerCase();
  if (info?.state !== 'live' || !expectedNonce || expectedNonce !== directive.nonce) {
    logger(`Rejected session bind for ${directive.target}: nonce mismatch or session not live`);
    return { handled: true, silent: true };
  }

  // Consume one-time nonce and attach durable Kylon Thread metadata to the hc session
  if (typeof hc.setLabels === 'function') {
    await hc
      .setLabels(directive.target, {
        kylon_bind: '',
        kylon_room: parsed.roomId,
        kylon_thread: threadRootId,
      })
      .catch((err) => logger(`hc.setLabels warning for ${directive.target}: ${err.message}`));
  }

  const displayTitle = directive.title || directive.target;
  await upsertRoute(config.configPath, {
    roomId: parsed.roomId,
    roomName: parsed.roomName,
    threadRootId,
    target: directive.target,
    title: displayTitle,
    handedOverFrom: directive.fromTarget || undefined,
    description: `Session thread for ${directive.target}`,
  });

  if (threadsClient && parsed.workspaceId) {
    await threadsClient
      .renameThread({
        workspaceId: parsed.workspaceId,
        roomId: parsed.roomId,
        threadRootId,
        title: displayTitle,
      })
      .catch((err) => logger(`renameThread warning for ${threadRootId}: ${err.message}`));
  }

  let handoverLine = '';
  if (directive.fromTarget) {
    const oldRoute = await markRouteHandedOver(config.configPath, {
      roomId: parsed.roomId,
      fromTarget: directive.fromTarget,
      toTarget: directive.target,
      toThreadRootId: threadRootId,
      toTitle: displayTitle,
    });

    if (oldRoute?.match?.threadRootId) {
      const newLink = formatThreadLink({
        workspaceId: parsed.workspaceId,
        roomId: parsed.roomId,
        threadRootId,
        label: displayTitle,
      });
      const oldLink = formatThreadLink({
        workspaceId: parsed.workspaceId,
        roomId: parsed.roomId,
        threadRootId: oldRoute.match.threadRootId,
        label: oldRoute.title || directive.fromTarget,
      });
      handoverLine = `（交接自 ${oldLink}）`;

      if (threadsClient && parsed.workspaceId) {
        await threadsClient
          .postThreadNote({
            workspaceId: parsed.workspaceId,
            roomId: parsed.roomId,
            threadRootId: oldRoute.match.threadRootId,
            text: `会话 \`${directive.fromTarget}\` 已交接给新会话 ${newLink}，本线程归档保留。`,
          })
          .catch((err) => logger(`postThreadNote warning for old thread: ${err.message}`));
      }
    }
  }

  return {
    handled: true,
    silent: false,
    text: `会话 \`${directive.target}\` 已绑定到本线程${handoverLine}，直接在这里对话即可。`,
  };
}
