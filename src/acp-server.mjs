import { createInterface } from 'node:readline';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { loadConfig, resolveRoute, resolveProject } from './config.mjs';
import { flattenPromptBlocks, parseIncomingPrompt, stripLeadingMentions } from './prompt-parser.mjs';
import { createHcClient } from './hc-client.mjs';
import { createKylonFeedback } from './kylon-feedback.mjs';
import { createKylonThreadsClient } from './kylon-threads.mjs';
import { tryHandleVerifiedSessionBind } from './session-bind.mjs';
import { createAsyncDeliveryStore, tryHandleVerifiedAsyncDelivery } from './async-delivery.mjs';
import { createWatermarkStore } from './watermark-store.mjs';
import { needsRestartRecovery, attemptRestartRecovery } from './session-recovery.mjs';
import { handleBlockedCardInteraction } from './blocked-dialog.mjs';
import { handleMediaRewindCardInteraction } from './media-400-recovery.mjs';
import {
  extractAttachmentDirectives,
  uploadAndAttachFiles,
  uploadLocalFiles,
  downloadAndStageInboundAttachments,
  appendInboundAttachmentsNote,
} from './attachments.mjs';
import {
  fetchInboundMessageContext,
  appendInboundContextNote,
} from './message-context.mjs';
import { rewriteLocalFileLinks } from './local-file-links.mjs';
import { extractRichUiDirectives, publishRichUi } from './ui-cards.mjs';
import {
  handleShortcut,
  forwardToChief,
  renderProjectLobby,
  handleLobbyCardInteraction,
  handleNewSessionCardInteraction,
  handleHandoverCardInteraction,
  handleSwitchCardInteraction,
  parseThreadMenuCardInteraction,
  formatTaggedReply,
} from './router.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_LOG_FILE = resolve(__dirname, '../logs/router.log');

const MAX_STDERR_LINE_CHARS = 300;
const MAX_STDERR_TOTAL_BYTES = 16 * 1024;
const MAX_LOG_FILE_LINE_CHARS = 800;
let stderrBytesWritten = 0;

function defaultLogger(msg) {
  const flat = String(msg ?? '').replace(/\s+/g, ' ').trim();
  const ts = new Date().toISOString();
  const fileLine = `[${ts}] ${flat.length > MAX_LOG_FILE_LINE_CHARS ? `${flat.slice(0, MAX_LOG_FILE_LINE_CHARS)}…` : flat}\n`;
  if (stderrBytesWritten < MAX_STDERR_TOTAL_BYTES) {
    const stderrText = flat.length > MAX_STDERR_LINE_CHARS ? `${flat.slice(0, MAX_STDERR_LINE_CHARS)}…` : flat;
    const stderrLine = `[herdr-acp-router] [${ts}] ${stderrText}\n`;
    stderrBytesWritten += Buffer.byteLength(stderrLine, 'utf8');
    process.stderr.write(stderrLine);
  }
  try {
    mkdirSync(dirname(DEFAULT_LOG_FILE), { recursive: true });
    appendFileSync(DEFAULT_LOG_FILE, fileLine, 'utf8');
  } catch {
    // Best-effort local diagnostic log
  }
}

export function createAcpServer({
  input = process.stdin,
  output = process.stdout,
  logger = defaultLogger,
  configPath,
  hcClientFactory = createHcClient,
  feedbackFactory = createKylonFeedback,
  threadsClientFactory = createKylonThreadsClient,
  attachmentUploader = uploadAndAttachFiles,
  localFileUploader = uploadLocalFiles,
  inboundAttachmentStager = downloadAndStageInboundAttachments,
  inboundContextFetcher = fetchInboundMessageContext,
  richUiPublisher = publishRichUi,
  asyncDeliveryStore = createAsyncDeliveryStore(),
  asyncDeliveryExec = undefined,
} = {}) {
  let initialized = false;
  const sessions = new Map();
  const activePrompts = new Map(); // sessionId -> AbortController
  const seenTriggerIds = new Set();

  function writeJson(obj) {
    output.write(JSON.stringify(obj) + '\n');
  }

  function sendResult(id, result) {
    writeJson({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    writeJson({ jsonrpc: '2.0', id, error });
  }

  function sendNotification(method, params) {
    writeJson({ jsonrpc: '2.0', method, params });
  }

  function emitAgentMessage(sessionId, text) {
    const messageId = `msg_${randomUUID().slice(0, 12)}`;
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId,
        content: {
          type: 'text',
          text,
        },
      },
    });
  }

  function rememberTrigger(triggerMessageId) {
    if (!triggerMessageId) return false;
    if (seenTriggerIds.has(triggerMessageId)) return true;
    seenTriggerIds.add(triggerMessageId);
    if (seenTriggerIds.size > 200) {
      const oldest = seenTriggerIds.values().next().value;
      seenTriggerIds.delete(oldest);
    }
    return false;
  }

  async function handleMessage(msg) {
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;

    if (!method || typeof method !== 'string') {
      if (isRequest) sendError(id, -32600, 'Invalid Request');
      return;
    }

    if (method === 'initialize') {
      initialized = true;
      sendResult(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            image: false,
            audio: false,
            embeddedContext: false,
          },
          sessionCapabilities: {
            resume: {},
            load: {},
            list: {},
            close: {},
          },
        },
        agentInfo: {
          name: 'herdr-acp-router',
          title: 'Herdr ACP Router',
          version: '0.1.0',
        },
        authMethods: [],
      });
      return;
    }

    if (!initialized) {
      if (isRequest) sendError(id, -32600, 'Server not initialized');
      return;
    }

    if (method === 'session/new') {
      const sessionId = `sess_${randomUUID().slice(0, 12)}`;
      const mcpSummary = Array.isArray(params?.mcpServers)
        ? params.mcpServers.map((s) => ({
            name: s?.name,
            type: s?.type,
            envKeys: Array.isArray(s?.env) ? s.env.map((e) => e?.name) : Object.keys(s?.env || {}),
          }))
        : [];
      logger(`session/new id=${sessionId} hasKylonToken=${Boolean(process.env.KYLON_API_TOKEN)} hasKylonBin=${Boolean(process.env.KYLON_BIN)} mcp=${JSON.stringify(mcpSummary)}`);
      sessions.set(sessionId, {
        sessionId,
        cwd: params?.cwd || process.cwd(),
        mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
        createdAt: new Date().toISOString(),
      });
      sendResult(id, { sessionId });
      return;
    }

    if (method === 'session/load' || method === 'session/resume') {
      const sessionId = params?.sessionId || `sess_${randomUUID().slice(0, 12)}`;
      if (!sessions.has(sessionId)) {
        sessions.set(sessionId, {
          sessionId,
          cwd: params?.cwd || process.cwd(),
          createdAt: new Date().toISOString(),
        });
      }
      sendResult(id, method === 'session/resume' ? { sessionId } : {});
      return;
    }

    if (method === 'session/list') {
      sendResult(id, {
        sessions: [...sessions.values()].map((s) => ({
          sessionId: s.sessionId,
          cwd: s.cwd,
        })),
      });
      return;
    }

    if (method === 'session/close') {
      if (params?.sessionId) {
        const controller = activePrompts.get(params.sessionId);
        if (controller) controller.abort();
        sessions.delete(params.sessionId);
      }
      sendResult(id, {});
      return;
    }

    if (method === 'session/cancel') {
      const controller = activePrompts.get(params?.sessionId);
      if (controller) controller.abort();
      return;
    }

    if (method === 'session/prompt') {
      const sessionId = params?.sessionId;
      if (!sessionId || !sessions.has(sessionId)) {
        sendError(id, -32602, `Unknown sessionId: ${sessionId}`);
        return;
      }

      const controller = new AbortController();
      activePrompts.set(sessionId, controller);

      try {
        const config = await loadConfig(configPath);
        const hc = hcClientFactory(config.hcBin);
        const rawText = flattenPromptBlocks(params?.prompt);
        let parsed = parseIncomingPrompt(rawText);
        logger(`prompt parsed ws=${parsed.workspaceId} room=${parsed.roomId} thread=${parsed.threadRootId} trigger=${parsed.triggerMessageId} authorType=${parsed.authorType} ctxKeys=${JSON.stringify(parsed.ctxKeys)} sections=${JSON.stringify(parsed.ctxSections || [])}`);

        // Idempotency guard against duplicate trigger delivery
        if (rememberTrigger(parsed.triggerMessageId)) {
          logger(`Skipping duplicate trigger message ${parsed.triggerMessageId}`);
          emitAgentMessage(sessionId, 'NO_REPLY');
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        const project = resolveProject(config, parsed);
        const route = resolveRoute(config, parsed);
        const threadsClient = threadsClientFactory({ kylonBin: config.kylonBin, logger });

        // Verified Mac-initiated session-thread spawn (`[bind:<target>:<nonce>]`)
        // Checked cryptographically against local `hc label <target> kylon_bind=<nonce>` BEFORE anti-loop guard.
        const bindResult = await tryHandleVerifiedSessionBind({
          rawPromptText: rawText,
          parsed,
          config,
          hc,
          threadsClient,
          logger,
        });
        if (bindResult?.handled) {
          emitAgentMessage(sessionId, bindResult.silent ? 'NO_REPLY' : bindResult.text);
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        // Verified Mac-initiated rich async delivery (`[herdr-async-deliver]` + eventId + nonce)
        // Uploads local PNG/HTML attachments directly from Mac Mini disk & publishes native KYLON_CARD
        // straight into the session's Thread with zero LLM tokens and zero room clutter.
        const asyncDeliveryResult = await tryHandleVerifiedAsyncDelivery({
          rawPromptText: rawText,
          parsed,
          config,
          asyncDeliveryStore,
          kylonBin: config.kylonBin,
          ...(asyncDeliveryExec ? { exec: asyncDeliveryExec } : {}),
          uploadFilesFn: localFileUploader,
          publishRichUiFn: richUiPublisher,
          logger,
        });
        if (asyncDeliveryResult?.handled) {
          emitAgentMessage(sessionId, 'NO_REPLY');
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        // Anti-loop guard: ignore non-human messages unless explicitly allowed
        if (parsed.isKylonEnvelope && parsed.authorType !== 'human' && !route?.allowNonHuman) {
          logger(`Ignoring non-human message from ${parsed.authorName || parsed.authorType}`);
          emitAgentMessage(sessionId, 'NO_REPLY');
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        // Hard owner allowlist guard: mechanically reject unauthorized humans before touching hc
        const effectiveAllowlist = route?.allowedUserIds?.length
          ? route.allowedUserIds
          : config.allowedUserIds;
        if (
          parsed.isKylonEnvelope &&
          parsed.authorType === 'human' &&
          Array.isArray(effectiveAllowlist) &&
          effectiveAllowlist.length > 0 &&
          (!parsed.authorId || !effectiveAllowlist.includes(parsed.authorId))
        ) {
          logger(`Blocked unauthorized sender authorId=${parsed.authorId || 'unknown'} authorName=${parsed.authorName || 'unknown'}`);
          emitAgentMessage(sessionId, '此本机编码通道仅授权给指定所有者操作，已拦截未授权请求。');
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        const feedback = config.statusReactions
          ? feedbackFactory({
              kylonBin: config.kylonBin,
              icons: config.icons,
              stripMentions: config.stripMentions,
              allowNonHuman: Boolean(route?.allowNonHuman),
              pollIntervalMs: config.queuePollIntervalMs,
              logger,
            })
          : null;

        const cleanUserText = stripLeadingMentions(parsed.userText, config.stripMentions);
        let inboundAttachments = Array.isArray(parsed.attachments) ? parsed.attachments : [];
        let inboundAnnotations = [];
        let fetchedInboundContext = false;
        const hasPromptAnnotations = Boolean(parsed.promptAnnotations);
        const hasQuotedMessage = Boolean(parsed.quotedMessage);
        const isCardSubmission = /^\s*(?:UI card summary:|Interaction:)/i.test(cleanUserText);

        // If the visible message body is empty after stripping @mentions (e.g. `@Coding Chief`
        // sent with Kylon native annotations attached), inspect the trigger message before
        // rejecting it as empty.
        if (
          !cleanUserText &&
          inboundAttachments.length === 0 &&
          !hasPromptAnnotations &&
          !hasQuotedMessage &&
          parsed.isKylonEnvelope &&
          parsed.workspaceId &&
          parsed.roomId
        ) {
          fetchedInboundContext = true;
          const extraCtx = await inboundContextFetcher({
            ctx: parsed,
            kylonBin: config.kylonBin,
            feedback,
            allowResolveMissingId: true,
            allowCliFallback: true,
            logger,
          });
          if (extraCtx?.messageId && !parsed.triggerMessageId) {
            if (rememberTrigger(extraCtx.messageId)) {
              logger(`Skipping duplicate resolved trigger message ${extraCtx.messageId}`);
              emitAgentMessage(sessionId, 'NO_REPLY');
              sendResult(id, { stopReason: 'end_turn' });
              return;
            }
            parsed = { ...parsed, triggerMessageId: extraCtx.messageId };
          }
          if (Array.isArray(extraCtx?.annotations) && extraCtx.annotations.length > 0) {
            inboundAnnotations = extraCtx.annotations;
          }
          if (Array.isArray(extraCtx?.attachments) && extraCtx.attachments.length > 0) {
            inboundAttachments = extraCtx.attachments;
          }
        }

        const hasInboundAttachmentsInit = inboundAttachments.length > 0;
        const hasInboundAnnotationsInit = inboundAnnotations.length > 0 || hasPromptAnnotations;

        if (!cleanUserText && !hasInboundAttachmentsInit && !hasInboundAnnotationsInit && !hasQuotedMessage) {
          emitAgentMessage(sessionId, '收到空消息，未转发给本机 Chief。');
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        // Handle `!new` form card & Project Lobby provider-modal submissions before lobby/shortcuts
        const newSessionCardReply = await handleNewSessionCardInteraction(cleanUserText, {
          config,
          project,
          hc,
          parsed,
          threadsClient,
        });
        if (newSessionCardReply !== null) {
          if (typeof newSessionCardReply === 'object' && newSessionCardReply.cardSpec) {
            const { warnings } = await richUiPublisher({
              htmlItems: [],
              cardSpecs: [newSessionCardReply.cardSpec],
              cardFilePaths: [],
              ctx: parsed,
              kylonBin: config.kylonBin,
              logger,
            });
            const msgText = [newSessionCardReply.text, ...warnings].filter(Boolean).join('\n\n');
            emitAgentMessage(sessionId, msgText);
            sendResult(id, { stopReason: 'end_turn' });
            return;
          }
          emitAgentMessage(sessionId, typeof newSessionCardReply === 'string' ? newSessionCardReply : newSessionCardReply.text);
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        // Handle Project Lobby attach-card submissions before shortcuts/forwarding
        const lobbyCardReply = await handleLobbyCardInteraction(cleanUserText, {
          config,
          project,
          hc,
          parsed,
          threadsClient,
        });
        if (lobbyCardReply !== null) {
          emitAgentMessage(sessionId, lobbyCardReply);
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        // Handle `!handover` selection card submissions
        const handoverCardReply = await handleHandoverCardInteraction(cleanUserText, {
          config,
          project,
          hc,
          parsed,
          threadsClient,
        });
        if (handoverCardReply !== null) {
          emitAgentMessage(sessionId, handoverCardReply);
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        // Handle 1-tap blocked-dialog approval card submissions directly via `hc keys`
        const blockedCardReply = await handleBlockedCardInteraction(cleanUserText, {
          route,
          hc,
        });
        if (blockedCardReply !== null) {
          const out = config.tagReplies && route ? formatTaggedReply(blockedCardReply, route) : blockedCardReply;
          emitAgentMessage(sessionId, out);
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        // Handle 1-tap media-400 `/rewind` recovery card submissions
        const mediaRewindReply = await handleMediaRewindCardInteraction(cleanUserText, {
          route,
          hc,
          watermarkStore: createWatermarkStore(),
        });
        if (mediaRewindReply !== null) {
          const out = config.tagReplies && route ? formatTaggedReply(mediaRewindReply, route) : mediaRewindReply;
          emitAgentMessage(sessionId, out);
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        // Handle `!switch` interactive model-switcher card submissions directly
        const switchCardReply = await handleSwitchCardInteraction(cleanUserText, {
          route,
          config,
          hc,
          parsed,
        });
        if (switchCardReply !== null) {
          if (typeof switchCardReply === 'object' && switchCardReply.cardSpec) {
            const { warnings } = await richUiPublisher({
              htmlItems: [],
              cardSpecs: [switchCardReply.cardSpec],
              cardFilePaths: [],
              ctx: parsed,
              kylonBin: config.kylonBin,
              logger,
            });
            const textBody = warnings.length
              ? `${switchCardReply.text}\n\n${warnings.join('\n')}`
              : switchCardReply.text;
            const out = config.tagReplies && route ? formatTaggedReply(textBody, route) : textBody;
            emitAgentMessage(sessionId, out);
            sendResult(id, { stopReason: 'end_turn' });
            return;
          }
          const replyStr = typeof switchCardReply === 'string' ? switchCardReply : switchCardReply.text;
          const out = config.tagReplies && route ? formatTaggedReply(replyStr, route) : replyStr;
          emitAgentMessage(sessionId, out);
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        // Handle `!menu` / `!panel` thread control card clicks by mapping directly to native shortcuts / `!now`
        let effectiveUserText = cleanUserText;
        const menuSub = parseThreadMenuCardInteraction(cleanUserText);
        if (menuSub !== null) {
          if (!route) {
            emitAgentMessage(sessionId, '当前线程未绑定本机会话，无法执行快捷控制。');
            sendResult(id, { stopReason: 'end_turn' });
            return;
          }
          if (menuSub.action === 'switch') {
            effectiveUserText = '!switch';
          } else if (menuSub.action === 'last') {
            effectiveUserText = '!last';
          } else if (menuSub.action === 'stop') {
            effectiveUserText = '!stop';
          } else if (menuSub.action === 'now') {
            if (!menuSub.prompt) {
              const msg = '未填写要插队的新指令，已保持当前轮次不变。';
              emitAgentMessage(sessionId, config.tagReplies ? formatTaggedReply(msg, route) : msg);
              sendResult(id, { stopReason: 'end_turn' });
              return;
            }
            effectiveUserText = `!now ${menuSub.prompt}`;
          }
        }

        // Check zero-LLM shortcuts first
        const shortcutReply = await handleShortcut(effectiveUserText, {
          config,
          project,
          route,
          hc,
          feedback,
          parsed,
          threadsClient,
        });
        if (shortcutReply !== null) {
          if (typeof shortcutReply === 'object' && shortcutReply.cardSpec) {
            const { warnings } = await richUiPublisher({
              htmlItems: [],
              cardSpecs: [shortcutReply.cardSpec],
              cardFilePaths: [],
              ctx: parsed,
              kylonBin: config.kylonBin,
              logger,
            });
            const msgText = [shortcutReply.text, ...warnings].filter(Boolean).join('\n\n');
            emitAgentMessage(sessionId, msgText);
            sendResult(id, { stopReason: 'end_turn' });
            return;
          }

          if (typeof shortcutReply === 'object' && shortcutReply.richPostProcess) {
            const { cleanedText: afterAttach, paths } = extractAttachmentDirectives(shortcutReply.text);
            const {
              cleanedText: afterRichUi,
              htmlItems,
              cardSpecs,
              cardFilePaths,
              parseWarnings,
            } = extractRichUiDirectives(afterAttach);

            let finalText = afterRichUi;
            const allWarnings = [...parseWarnings];
            let preUploadedByPath = {};

            if (paths.length > 0) {
              const { attachedIds, uploadedByPath, warnings } = await attachmentUploader({
                paths,
                ctx: parsed,
                kylonBin: config.kylonBin,
                logger,
              });
              if (uploadedByPath) preUploadedByPath = uploadedByPath;
              allWarnings.push(...warnings);
              if (!finalText && attachedIds.length > 0) {
                finalText = `已附上 ${attachedIds.length} 个文件。`;
              }
            }

            if (finalText && finalText.includes('file://')) {
              const rewritten = await rewriteLocalFileLinks({
                text: finalText,
                ctx: parsed,
                kylonBin: config.kylonBin,
                uploadFilesFn: localFileUploader,
                preUploadedByPath,
                logger,
              });
              finalText = rewritten.text;
            }

            if (htmlItems.length > 0 || cardSpecs.length > 0 || cardFilePaths.length > 0) {
              const { htmlPublished, cardsPublished, warnings } = await richUiPublisher({
                htmlItems,
                cardSpecs,
                cardFilePaths,
                ctx: parsed,
                kylonBin: config.kylonBin,
                logger,
              });
              allWarnings.push(...warnings);
              if (!finalText && (htmlPublished > 0 || cardsPublished > 0)) {
                finalText = cardsPublished > 0 ? '请在下方卡片确认下一步。' : '已生成页面预览，见下方卡片。';
              }
            }

            if (allWarnings.length > 0) {
              finalText = [finalText, ...allWarnings].filter(Boolean).join('\n\n');
            }

            const rawOut = finalText || shortcutReply.text;
            const taggedOut = config.tagReplies && route ? formatTaggedReply(rawOut, route) : rawOut;
            emitAgentMessage(sessionId, taggedOut);
            sendResult(id, { stopReason: 'end_turn' });
            return;
          }

          emitAgentMessage(sessionId, shortcutReply);
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        if (!route) {
          if (project && !parsed.threadRootId) {
            const lobby = await renderProjectLobby({ project, config, hc, parsed });
            const lobbyText = typeof lobby === 'string' ? lobby : lobby.text;
            const lobbyWarnings = [];
            if (typeof lobby === 'object' && lobby.cardSpec) {
              const { warnings } = await richUiPublisher({
                htmlItems: [],
                cardSpecs: [lobby.cardSpec],
                cardFilePaths: [],
                ctx: parsed,
                kylonBin: config.kylonBin,
                logger,
              });
              lobbyWarnings.push(...warnings);
            }
            emitAgentMessage(sessionId, [lobbyText, ...lobbyWarnings].filter(Boolean).join('\n\n'));
            sendResult(id, { stopReason: 'end_turn' });
            return;
          }
          if (project && parsed.threadRootId) {
            emitAgentMessage(
              sessionId,
              '当前 Thread 尚未绑定本机 `hc` 会话。发 `!bind <会话名>`（如 `!bind chief3`）即可绑定，或发 `!status` 查看本机在线会话。'
            );
            sendResult(id, { stopReason: 'end_turn' });
            return;
          }
          const roomHint = parsed.roomId
            ? `roomId=\`${parsed.roomId}\`${parsed.threadRootId ? `, threadRootId=\`${parsed.threadRootId}\`` : ''}`
            : '无房间上下文';
          emitAgentMessage(
            sessionId,
            `尚未在 \`${config.configPath}\` 中为当前上下文（${roomHint}）配置路由目标。请添加对应的 \`Thread → Chief\` 映射，或发 \`!routes\` / \`!status\` 查看现状。`
          );
          sendResult(id, { stopReason: 'end_turn' });
          return;
        }

        // For normal routed human messages with non-empty text, also check the trigger message
        // via fast REST so native Kylon annotations attached alongside a comment are never dropped.
        if (
          !fetchedInboundContext &&
          !hasPromptAnnotations &&
          !isCardSubmission &&
          parsed.isKylonEnvelope &&
          parsed.workspaceId &&
          parsed.roomId &&
          parsed.triggerMessageId
        ) {
          fetchedInboundContext = true;
          const extraCtx = await inboundContextFetcher({
            ctx: parsed,
            kylonBin: config.kylonBin,
            feedback,
            allowResolveMissingId: false,
            allowCliFallback: false,
            logger,
          });
          if (Array.isArray(extraCtx?.annotations) && extraCtx.annotations.length > 0) {
            inboundAnnotations = extraCtx.annotations;
          }
          if (inboundAttachments.length === 0 && Array.isArray(extraCtx?.attachments) && extraCtx.attachments.length > 0) {
            inboundAttachments = extraCtx.attachments;
          }
        }

        // Merge any Kylon native annotations / quoted message context, then download & stage
        // inbound Kylon attachments via `hc put` before forwarding to Chief.
        // If the target session rebooted (`stopped_by_restart` or bare shell), recover it FIRST so
        // `hc put` stages attachments into the fresh live terminal slot.
        let promptForChief = appendInboundContextNote(effectiveUserText, {
          annotations: inboundAnnotations,
          promptAnnotations: parsed.promptAnnotations,
          quotedMessage: parsed.quotedMessage,
        });
        const inboundWarnings = [];
        if (inboundAttachments.length > 0) {
          if (typeof hc.get === 'function') {
            try {
              const preInfo = await hc.get(route.target);
              if (needsRestartRecovery(preInfo) && !route?.handedOverTo?.threadRootId) {
                const preRecovery = await attemptRestartRecovery({
                  target: route.target,
                  info: preInfo,
                  route,
                  project,
                  config,
                  hc,
                  watermarkStore: createWatermarkStore(),
                  logger,
                });
                if (!preRecovery.recovered) {
                  const errMsg =
                    preRecovery.message ||
                    `目标会话 \`${route.target}\` 当前不可用（state=${preInfo.state}），未送达消息。`;
                  emitAgentMessage(sessionId, config.tagReplies ? formatTaggedReply(errMsg, route) : errMsg);
                  sendResult(id, { stopReason: 'end_turn' });
                  return;
                }
              }
            } catch {
              // Let forwardToChief handle missing target cleanly
            }
          }
          const { staged, warnings } = await inboundAttachmentStager({
            attachments: inboundAttachments,
            target: route.target,
            ctx: parsed,
            kylonBin: config.kylonBin,
            hc,
            logger,
          });
          inboundWarnings.push(...warnings);
          promptForChief = appendInboundAttachmentsNote(promptForChief, staged);
        }

        const result = await forwardToChief({
          userText: promptForChief,
          parsed,
          route,
          config,
          hc,
          feedback,
          signal: controller.signal,
        });

        if (result.stopReason === 'cancelled') {
          sendResult(id, { stopReason: 'cancelled' });
          return;
        }

        if (result.silent) {
          emitAgentMessage(sessionId, 'NO_REPLY');
          sendResult(id, { stopReason: result.stopReason || 'end_turn' });
          return;
        }

        const { cleanedText: afterAttach, paths } = extractAttachmentDirectives(result.text);
        const {
          cleanedText: afterRichUi,
          htmlItems,
          cardSpecs,
          cardFilePaths,
          parseWarnings,
        } = extractRichUiDirectives(afterAttach);

        let finalText = afterRichUi;
        const allWarnings = [...inboundWarnings, ...parseWarnings];
        let preUploadedByPath = {};

        if (paths.length > 0) {
          const { attachedIds, uploadedByPath, warnings } = await attachmentUploader({
            paths,
            ctx: parsed,
            kylonBin: config.kylonBin,
            logger,
          });
          if (uploadedByPath) preUploadedByPath = uploadedByPath;
          allWarnings.push(...warnings);
          if (!finalText && attachedIds.length > 0) {
            finalText = `已附上 ${attachedIds.length} 个文件。`;
          }
        }

        if (finalText && finalText.includes('file://')) {
          const rewritten = await rewriteLocalFileLinks({
            text: finalText,
            ctx: parsed,
            kylonBin: config.kylonBin,
            uploadFilesFn: localFileUploader,
            preUploadedByPath,
            logger,
          });
          finalText = rewritten.text;
        }

        const allCardSpecs = [
          ...cardSpecs,
          ...(Array.isArray(result.extraCards) ? result.extraCards : []),
        ];
        if (htmlItems.length > 0 || allCardSpecs.length > 0 || cardFilePaths.length > 0) {
          const { htmlPublished, cardsPublished, warnings } = await richUiPublisher({
            htmlItems,
            cardSpecs: allCardSpecs,
            cardFilePaths,
            ctx: parsed,
            kylonBin: config.kylonBin,
            logger,
          });
          allWarnings.push(...warnings);
          if (!finalText && (htmlPublished > 0 || cardsPublished > 0)) {
            finalText = cardsPublished > 0 ? '请在下方卡片确认下一步。' : '已生成页面预览，见下方卡片。';
          }
        }

        if (allWarnings.length > 0) {
          finalText = [finalText, ...allWarnings].filter(Boolean).join('\n\n');
        }

        const rawOut = finalText || result.text;
        const taggedOut = config.tagReplies && route ? formatTaggedReply(rawOut, route) : rawOut;
        emitAgentMessage(sessionId, taggedOut);
        sendResult(id, { stopReason: result.stopReason || 'end_turn' });
      } catch (err) {
        logger(`Prompt error: ${err.stack || err.message}`);
        emitAgentMessage(sessionId, `转接头执行出错：${err.message}`);
        sendResult(id, { stopReason: 'end_turn' });
      } finally {
        activePrompts.delete(sessionId);
      }
      return;
    }

    if (isRequest) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  }

  function start() {
    const rl = createInterface({ input, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        sendError(null, -32700, 'Parse error');
        return;
      }
      void handleMessage(msg);
    });
    return rl;
  }

  return { start, handleMessage };
}
