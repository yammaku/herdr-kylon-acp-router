/**
 * Generic, agent-agnostic handling for terminal confirmation/permission dialogs
 * (`hc get` reporting `status.state === 'blocked'`). Works identically across
 * Claude Code, Antigravity, Codex, and any CLI agent running inside `herdr-core`.
 */

function extractDialogSnippet(screenText = '') {
  const lines = String(screenText || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => !/^\[hc\]\s+only its screen:/i.test(l.trim()));

  // Trim blank padding top/bottom
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();

  // Keep the bottom ~22 lines where interactive permission dialogs live
  const tail = lines.slice(-22).join('\n').trim();
  return tail.length > 1400 ? tail.slice(-1400) : tail;
}

/**
 * Build a human-readable explanation + 1-tap Kylon approval card for a blocked session.
 */
export function buildBlockedDialogPayload({ target, info, screenText = '', hadIncomingMessage = false } = {}) {
  const safeTarget = String(target || 'session').trim();
  const kind = String(info?.status?.kind || 'permission').trim();
  const rawMsg = String(info?.status?.msg || '').trim();
  const shortMsg = rawMsg.length > 500 ? `${rawMsg.slice(0, 500)}…` : rawMsg;
  const snippet = extractDialogSnippet(screenText);

  const lines = [
    hadIncomingMessage
      ? `\`${safeTarget}\` 当前卡在终端确认弹窗（\`${kind}\`），刚才那条消息暂未送入，以免误触弹窗选项。`
      : `\`${safeTarget}\` 当前卡在终端确认弹窗（\`${kind}\`），正在等你确认后才能继续执行。`,
  ];
  if (shortMsg) {
    lines.push('', `待确认内容：\`${shortMsg}\``);
  }
  if (snippet) {
    lines.push('', '当前弹窗画面：', '```', snippet, '```');
  }
  lines.push('', '请直接在下方卡片一键处理（处理后如有未发出的指令，再发或让它继续即可）。');

  const cardSpec = {
    question: `请处理 \`${safeTarget}\` 的终端确认弹窗（未点选前保持暂停等待）`,
    actions: [
      { actionId: 'blocked_approve', label: '允许执行（发送 Yes）', style: 'primary' },
      { actionId: 'blocked_deny', label: '拒绝该操作（选 No）', style: 'danger' },
      { actionId: 'blocked_cancel', label: '取消弹窗（发送 Esc）', style: 'secondary' },
    ],
    fallbackText: `请处理终端确认弹窗（${safeTarget}）：选择允许执行（Yes）、拒绝该操作（No）或取消弹窗（Esc）；未点选前保持等待。`,
  };

  return {
    text: lines.join('\n'),
    cardSpec,
  };
}

/**
 * Parse a Kylon UI card submission from a blocked-dialog approval card.
 */
export function parseBlockedCardInteraction(userText) {
  const raw = String(userText || '');
  if (!/Interaction:/i.test(raw)) return null;
  if (!/请处理.*终端确认弹窗|blocked_(?:approve|deny|cancel)/i.test(raw)) return null;

  if (/允许执行（发送 Yes）|blocked_approve/i.test(raw)) {
    return { decision: 'approve', keys: ['enter'], label: '允许执行（Enter）' };
  }
  if (/拒绝该操作（选 No）|blocked_deny/i.test(raw)) {
    return { decision: 'deny', keys: ['down', 'enter'], label: '拒绝该操作（No）' };
  }
  if (/取消弹窗（发送 Esc）|blocked_cancel/i.test(raw)) {
    return { decision: 'cancel', keys: ['esc'], label: '取消弹窗（Esc）' };
  }
  return null;
}

/**
 * Detect interactive dialogs where the default highlighted option (`❯` / `›`) is a negative/exit
 * choice (e.g. Claude Code's folder trust check: `❯ No, exit` followed by `Yes, I trust this folder`).
 */
export function isNoFirstDialog(screenText = '') {
  const lines = String(screenText || '').replace(/\r\n/g, '\n').split('\n');
  let focusedLine = '';
  let hasYesOption = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^[❯›>]\s*(?:no\b|exit\b|cancel\b|deny\b|拒绝|退出|取消)/i.test(trimmed)) {
      focusedLine = trimmed;
    }
    if (/^(?:[❯›>\d.)\s-]*)?(?:yes\b|allow\b|trust\b|允许|信任)/i.test(trimmed)) {
      hasYesOption = true;
    }
  }
  return Boolean(focusedLine && hasYesOption);
}

/**
 * Handle a one-tap blocked-dialog card submission by sending the corresponding terminal key(s).
 */
export async function handleBlockedCardInteraction(userText, { route, hc } = {}) {
  const action = parseBlockedCardInteraction(userText);
  if (!action) return null;
  if (!route?.target) {
    return '当前线程未绑定本机会话，无法处理弹窗。';
  }

  let info;
  try {
    info = await hc.get(route.target);
  } catch (err) {
    return `未找到会话 \`${route.target}\`（${err.message}）。`;
  }

  if (info?.state !== 'live') {
    return `会话 \`${route.target}\` 当前未运行（state=${info?.state || 'unknown'}）。`;
  }

  if (info?.status?.state !== 'blocked') {
    return `\`${route.target}\` 当前已不在弹窗等待状态（state=${info?.status?.state || 'idle'}），无需重复按键。`;
  }

  let keys = action.keys;
  if ((action.decision === 'approve' || action.decision === 'deny') && typeof hc.read === 'function') {
    const snap = await hc.read(route.target, 25).catch(() => ({ text: '' }));
    if (isNoFirstDialog(snap?.text || '')) {
      keys = action.decision === 'approve' ? ['down', 'enter'] : ['enter'];
    }
  }

  await hc.keys(route.target, keys);
  return `已向 \`${route.target}\` 发送「${action.label}」，弹窗已解除并继续执行。`;
}
