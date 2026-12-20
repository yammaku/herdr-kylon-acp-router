/**
 * Generic, agent-agnostic handling for terminal confirmation/permission dialogs
 * (`hc get` reporting `status.state === 'blocked'`). Works identically across
 * Claude Code, Antigravity, Codex, and any CLI agent running inside `herdr-core`.
 */

import { isForegroundPromptIdle } from './reply-extractor.mjs';

const REAL_BLOCKED_DIALOG_RE =
  /\b(?:esc to (?:cancel|interrupt|reject)|enter to (?:confirm|select|submit)|allow once|always allow|yes,\s*i trust|no,\s*exit|do you want to|approve\s*\/\s*reject|\[y\/n\]|\(y\/n\))\b|^[❯›]\s*(?:\d+[.)]\s*)?(?:yes\b|no\b|allow\b|deny\b|approve\b|reject\b|proceed\b|trust\b|exit\b|cancel\b)/im;

const AGY_PASSIVE_ARTIFACT_PILL_RE = /\b\d+\s+artifacts?\s*·\s*\/artifact\s+to\s+review\b/i;

/**
 * Isolated CLI compatibility guard for false-positive `status.state === 'blocked'` states
 * where the terminal is actually idle at its normal input prompt (no interactive modal).
 * Specifically, Antigravity (`agy`) displays a passive footer pill `N artifact · /artifact to review`
 * above an idle `>` prompt after writing an artifact, which `herdr-core` reports as
 * `{ app: "antigravity", kind: "permission", msg: "Approve plan", state: "blocked" }`.
 */
export function isPassiveBlockedStatus(info, screenText = '') {
  if (info?.status?.state !== 'blocked') return false;
  if (String(info?.status?.app || '').trim().toLowerCase() !== 'antigravity') return false;

  const raw = String(screenText || '').replace(/\r\n/g, '\n');
  if (!raw.trim()) return false;
  if (!isForegroundPromptIdle(raw)) return false;

  const tail = raw.split('\n').slice(-15).join('\n');
  if (REAL_BLOCKED_DIALOG_RE.test(tail)) return false;

  const msg = String(info?.status?.msg || '').trim();
  return AGY_PASSIVE_ARTIFACT_PILL_RE.test(tail) || /^approve\s+plan$/i.test(msg);
}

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
export function buildBlockedDialogPayload({
  target,
  info,
  screenText = '',
  hadIncomingMessage = false,
  parentTarget = '',
  childAddress = '',
} = {}) {
  const safeTarget = String(target || 'session').trim();
  const safeChildAddr = String(childAddress || '').trim();
  const isChild = Boolean(safeChildAddr);
  const childName = String(info?.name || '').trim();
  const childDisplay = childName && childName !== safeChildAddr ? `${childName}（${safeChildAddr}）` : safeChildAddr;
  const safeParent = String(parentTarget || safeTarget).trim();
  const kind = String(info?.status?.kind || 'permission').trim();
  const rawMsg = String(info?.status?.msg || '').trim();
  const shortMsg = rawMsg.length > 500 ? `${rawMsg.slice(0, 500)}…` : rawMsg;
  const snippet = extractDialogSnippet(screenText);

  const lines = [
    isChild
      ? `子代理 \`${childDisplay}\`（隶属 \`${safeParent}\`）当前卡在终端确认弹窗（\`${kind}\`），正在等你确认后才能继续执行。`
      : hadIncomingMessage
        ? `\`${safeTarget}\` 当前卡在终端确认弹窗（\`${kind}\`），刚才那条消息暂未送入，以免误触弹窗选项。`
        : `\`${safeTarget}\` 当前卡在终端确认弹窗（\`${kind}\`），正在等你确认后才能继续执行。`,
  ];
  if (shortMsg) {
    lines.push('', `待确认内容：\`${shortMsg}\``);
  }
  if (snippet) {
    lines.push('', '当前弹窗画面：', '```', snippet, '```');
  }
  lines.push(
    '',
    isChild
      ? '请直接在下方卡片一键处理该子代理弹窗（处理后子代理会自动继续执行）。'
      : '请直接在下方卡片一键处理（处理后如有未发出的指令，再发或让它继续即可）。'
  );

  const cardSpec = {
    question: isChild
      ? `请处理子代理 \`${childDisplay}\` 的终端确认弹窗（未点选前保持暂停等待）`
      : `请处理 \`${safeTarget}\` 的终端确认弹窗（未点选前保持暂停等待）`,
    actions: [
      { actionId: 'blocked_approve', label: '允许执行（发送 Yes）', style: 'primary' },
      { actionId: 'blocked_deny', label: '拒绝该操作（选 No）', style: 'danger' },
      { actionId: 'blocked_cancel', label: '取消弹窗（发送 Esc）', style: 'secondary' },
    ],
    fallbackText: isChild
      ? `请处理子代理终端确认弹窗（${childDisplay} [child:${safeChildAddr}]，父会话：${safeParent}）：选择允许执行（Yes）、拒绝该操作（No）或取消弹窗（Esc）；未点选前保持等待。`
      : `请处理终端确认弹窗（${safeTarget}）：选择允许执行（Yes）、拒绝该操作（No）或取消弹窗（Esc）；未点选前保持等待。`,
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

  const childMatch = raw.match(/\[child:([A-Za-z0-9._/-]{1,64})\]/);
  const childAddress = childMatch ? childMatch[1] : '';

  if (/允许执行（发送 Yes）|blocked_approve/i.test(raw)) {
    return { decision: 'approve', keys: ['enter'], label: '允许执行（Enter）', childAddress };
  }
  if (/拒绝该操作（选 No）|blocked_deny/i.test(raw)) {
    return { decision: 'deny', keys: ['down', 'enter'], label: '拒绝该操作（No）', childAddress };
  }
  if (/取消弹窗（发送 Esc）|blocked_cancel/i.test(raw)) {
    return { decision: 'cancel', keys: ['esc'], label: '取消弹窗（Esc）', childAddress };
  }
  return null;
}

/**
 * Mechanically verify that `childAddress` is a live descendant (child / grandchild, up to depth 5)
 * of `parentTarget` so a blocked-dialog card in one Chief's thread can never send keys to another
 * Chief's or unrelated terminal.
 */
export async function isDescendantTerminal(hc, { childAddress, parentTarget, maxDepth = 5 } = {}) {
  const safeChild = String(childAddress || '').trim();
  const safeParent = String(parentTarget || '').trim();
  if (!safeChild || !safeParent) return { ok: false, reason: 'missing_target' };

  let parentInfo;
  try {
    parentInfo = await hc.get(safeParent);
  } catch (err) {
    return { ok: false, reason: `parent_not_found:${err.message}` };
  }
  const parentAddress = String(parentInfo?.address || '').trim();
  const parentNames = new Set([safeParent, parentAddress, parentInfo?.name].filter(Boolean));

  const byAddress = new Map();
  if (typeof hc.list === 'function') {
    const all = await hc.list().catch(() => []);
    for (const t of all) {
      if (t?.address) byAddress.set(t.address, t);
    }
  }

  let cur = safeChild;
  const visited = new Set();
  for (let depth = 0; depth < maxDepth; depth++) {
    if (!cur || visited.has(cur)) break;
    visited.add(cur);
    let node = byAddress.get(cur);
    if (!node) {
      node = await hc.get(cur).catch(() => null);
    }
    if (!node) {
      return { ok: false, reason: depth === 0 ? 'child_not_found' : 'not_a_descendant' };
    }
    if (depth === 0 && node.state && node.state !== 'live') {
      return { ok: false, reason: 'child_not_live', state: node.state };
    }
    if (!node.parent) break;
    const p = String(node.parent).trim();
    if (parentNames.has(p)) {
      return { ok: true, parentAddress };
    }
    cur = p;
  }
  return { ok: false, reason: 'not_a_descendant' };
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

  const targetAddr = action.childAddress || route.target;
  const isChild = Boolean(action.childAddress);

  if (isChild) {
    const check = await isDescendantTerminal(hc, {
      childAddress: targetAddr,
      parentTarget: route.target,
    });
    if (!check.ok) {
      if (check.reason === 'child_not_found' || check.reason === 'child_not_live') {
        return `子代理 \`${targetAddr}\` 已结束或已清理，无需再确认。`;
      }
      return `安全拒绝：终端 \`${targetAddr}\` 不是当前会话 \`${route.target}\` 旗下的活动子代理，已阻止按键操作。`;
    }
  }

  let info;
  try {
    info = await hc.get(targetAddr);
  } catch (err) {
    return `未找到${isChild ? '子代理' : '会话'} \`${targetAddr}\`（${err.message}）。`;
  }

  const displayLabel =
    isChild && info?.name && info.name !== targetAddr ? `${info.name}（${targetAddr}）` : targetAddr;

  if (info?.state !== 'live') {
    return `${isChild ? '子代理' : '会话'} \`${displayLabel}\` 当前未运行（state=${info?.state || 'unknown'}）。`;
  }

  if (info?.status?.state !== 'blocked') {
    return `${isChild ? '子代理 ' : ''}\`${displayLabel}\` 当前已不在弹窗等待状态（state=${info?.status?.state || 'idle'}），无需重复按键。`;
  }

  let keys = action.keys;
  if (typeof hc.read === 'function') {
    const snap = await hc.read(targetAddr, 35).catch(() => ({ text: '' }));
    const screenText = snap?.text || '';
    if (isPassiveBlockedStatus(info, screenText)) {
      return `${isChild ? '子代理 ' : ''}\`${displayLabel}\` 当前并没有真正的终端确认弹窗（仅是底部的被动 Artifact 审阅提示，终端已处于空闲输入状态），无需按键放行；直接发送下一条消息即可继续。`;
    }
    if ((action.decision === 'approve' || action.decision === 'deny') && isNoFirstDialog(screenText)) {
      keys = action.decision === 'approve' ? ['down', 'enter'] : ['enter'];
    }
  }

  await hc.keys(targetAddr, keys);
  return `已向${isChild ? '子代理 ' : ''}\`${displayLabel}\` 发送「${action.label}」，弹窗已解除并继续执行。`;
}
