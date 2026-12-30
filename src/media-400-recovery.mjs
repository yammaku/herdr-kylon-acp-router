/**
 * Detection and one-tap `/rewind` recovery for sessions poisoned by corrupted or
 * out-of-range media payloads (`INVALID_ARGUMENT (code 400)`).
 *
 * Detection and card routing are agent-agnostic; automated `/rewind` keystroke
 * driving is isolated strictly to Antigravity CLI (`app === 'antigravity'`),
 * while other CLIs safely direct the user to `!switch --fresh`.
 */

const MEDIA_400_RE =
  /INVALID_ARGUMENT\s*\(code 400\)|file or media data is empty, corrupted, or malformed|(?:400|INVALID_ARGUMENT)[\s\S]{0,160}(?:media|video|image|frame|audio|corrupted|malformed)/i;

const REWIND_MENU_RE = /Rewind Conversation/i;

export const DEFAULT_MEDIA_400_THRESHOLD = 2;
export const MAX_AUTO_REWIND_STEPS = 6;

export function isMedia400ErrorText(text = '') {
  return MEDIA_400_RE.test(String(text || ''));
}

/**
 * Track consecutive media-400 error turns in a session watermark.
 * Triggers `shouldAlert: true` once per poisoned streak once `consecutiveCount >= threshold`.
 */
export function recordMedia400Observation(
  prevState = null,
  {
    isError = false,
    isMedia400 = false,
    statusMs = null,
    turn = null,
    errorSnippet = '',
    threshold = DEFAULT_MEDIA_400_THRESHOLD,
  } = {}
) {
  const prev = prevState && typeof prevState === 'object' ? prevState : {};

  if (!isError) {
    if (!prev.consecutiveCount && !prev.alerted) {
      return { nextState: null, shouldAlert: false, changed: false };
    }
    return {
      nextState: {
        consecutiveCount: 0,
        alerted: false,
        lastErrorStatusMs: null,
        firstErrorTurn: null,
        lastErrorSnippet: '',
      },
      shouldAlert: false,
      changed: true,
    };
  }

  if (!isMedia400) {
    return { nextState: prevState || null, shouldAlert: false, changed: false };
  }

  const key = Number(statusMs) || 0;
  if (key > 0 && prev.lastErrorStatusMs === key) {
    return { nextState: prev, shouldAlert: false, changed: false };
  }

  const consecutiveCount = (Number(prev.consecutiveCount) || 0) + 1;
  const firstErrorTurn =
    prev.firstErrorTurn != null ? prev.firstErrorTurn : typeof turn === 'number' ? turn : null;
  const alreadyAlerted = Boolean(prev.alerted);
  const shouldAlert = consecutiveCount >= threshold && !alreadyAlerted;

  const nextState = {
    consecutiveCount,
    alerted: alreadyAlerted || shouldAlert,
    lastErrorStatusMs: key || prev.lastErrorStatusMs || null,
    firstErrorTurn,
    lastErrorSnippet: String(errorSnippet || '').trim().slice(0, 300),
  };

  return { nextState, shouldAlert, changed: true };
}

/**
 * Build an alert message + 1-tap Kylon recovery card when a session hits repeated media 400 errors.
 */
export function buildMediaRewindCardPayload({
  target,
  info = null,
  consecutiveCount = DEFAULT_MEDIA_400_THRESHOLD,
  rewindSteps = null,
  errorSnippet = '',
} = {}) {
  const safeTarget = String(target || 'session').trim();
  const app = String(info?.status?.app || '').trim().toLowerCase();
  const supportsAgyRewind = !app || app === 'antigravity';
  // Rewind back past the consecutive failed turns plus the poisoned media turn itself.
  const computedSteps = Math.min(
    MAX_AUTO_REWIND_STEPS,
    Math.max(1, Number(rewindSteps) || Number(consecutiveCount) || DEFAULT_MEDIA_400_THRESHOLD)
  );
  const shortSnippet = String(errorSnippet || info?.status?.msg || '').trim().slice(0, 260);

  const lines = [
    `会话 \`${safeTarget}\` 已连续 **${consecutiveCount}** 轮触发媒体类 \`INVALID_ARGUMENT (400)\` 报错（坏媒体留在上下文末尾后，后续对话和 \`/compact\` 都会持续失败）。`,
  ];
  if (shortSnippet) {
    lines.push('', `最近报错：\`${shortSnippet}\``);
  }

  if (supportsAgyRewind) {
    lines.push(
      '',
      `建议回退点：原地执行 \`/rewind\` 回退约 **${computedSteps}** 个回合到读入坏媒体前的上一个健康回合。仅裁剪末尾坏对话记录，**不改动磁盘代码文件**，保留此前完整上下文与线程绑定。`,
      '',
      '请在下方卡片一键确认回退，或选择暂不改动保持现场。'
    );
  } else {
    lines.push(
      '',
      `当前会话（\`${app}\`）不支持自动驱动 \`/rewind\`，建议发 \`!switch --fresh\` 开一条干净会话继续。`
    );
  }

  const cardSpec = supportsAgyRewind
    ? {
        question: `会话 \`${safeTarget}\` 连续报媒体 400，是否原地回退到上一个健康回合？`,
        actions: [
          {
            actionId: 'media_rewind_apply',
            label: `原地回退 ${computedSteps} 步并验证恢复（不改代码）`,
            style: 'primary',
          },
          {
            actionId: 'media_rewind_dismiss',
            label: '暂不回退，保持现场不动',
            style: 'secondary',
          },
        ],
        fallbackText: `会话 ${safeTarget} 连续 ${consecutiveCount} 轮出现媒体类 400 报错 [media-rewind:${safeTarget}:steps=${computedSteps}]：选择原地回退 ${computedSteps} 个回合到上一个健康回合（仅裁剪对话不改代码，回退后自动轻探针验证恢复），或暂不回退保持现场不动。`,
      }
    : {
        question: `会话 \`${safeTarget}\` 连续报媒体 400，建议切新会话恢复`,
        actions: [
          {
            actionId: 'media_rewind_dismiss',
            label: '知道了，暂不操作',
            style: 'secondary',
          },
        ],
        fallbackText: `会话 ${safeTarget} 连续 ${consecutiveCount} 轮出现媒体类 400 报错 [media-rewind:${safeTarget}:steps=0]：当前 CLI（${app}）不支持自动 /rewind，可发 !switch --fresh 切新会话恢复。`,
      };

  return {
    text: lines.join('\n'),
    cardSpec,
    rewindSteps: computedSteps,
  };
}

/**
 * Parse a Kylon UI card submission from a media-400 rewind recovery card.
 */
export function parseMediaRewindCardInteraction(userText) {
  const raw = String(userText || '');
  if (!/Interaction:/i.test(raw)) return null;
  if (!/\[media-rewind:|media_rewind_(?:apply|dismiss)/i.test(raw)) return null;

  const metaMatch = raw.match(/\[media-rewind:([A-Za-z0-9._/-]{1,64}):steps=(\d{1,2})\]/);
  const target = metaMatch ? metaMatch[1] : '';
  const steps = metaMatch ? Number(metaMatch[2]) : DEFAULT_MEDIA_400_THRESHOLD;

  if (/原地回退.*并验证恢复|media_rewind_apply/i.test(raw)) {
    return { decision: 'rewind', target, steps };
  }
  if (/暂不回退|知道了，暂不操作|media_rewind_dismiss/i.test(raw)) {
    return { decision: 'dismiss', target, steps: 0 };
  }
  return null;
}

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Handle a one-tap media-400 `/rewind` card click inside the owning session's thread.
 */
export async function handleMediaRewindCardInteraction(
  userText,
  { route, hc, watermarkStore = null, sleepFn = defaultSleep } = {}
) {
  const parsed = parseMediaRewindCardInteraction(userText);
  if (!parsed) return null;

  const boundTarget = String(route?.target || '').trim();
  if (!boundTarget) {
    return '当前线程未绑定本机 `hc` 会话，无法执行回退。';
  }
  if (parsed.target && parsed.target !== boundTarget) {
    return `安全拒绝：卡片目标 \`${parsed.target}\` 与当前线程绑定会话 \`${boundTarget}\` 不一致，已阻止回退操作。`;
  }

  if (parsed.decision === 'dismiss') {
    return `已按你的选择保持 \`${boundTarget}\` 现场不动，未执行回退。`;
  }

  let info;
  try {
    info = await hc.get(boundTarget);
  } catch (err) {
    return `无法读取 \`${boundTarget}\` 状态：${err.message}`;
  }
  if (info?.state !== 'live') {
    return `会话 \`${boundTarget}\` 当前不在线（state=${info?.state || 'unknown'}），无法执行 \`/rewind\`。`;
  }
  if (info?.status?.state === 'working') {
    return `会话 \`${boundTarget}\` 正在执行中（working），为免打断暂未执行 \`/rewind\`，待其停下后再试。`;
  }

  const app = String(info?.status?.app || '').trim().toLowerCase();
  if (app && app !== 'antigravity') {
    return `当前会话 \`${boundTarget}\` 运行在 \`${app}\`，暂不支持自动驱动 \`/rewind\`，请改用 \`!switch --fresh\` 开新会话恢复。`;
  }

  const steps = Math.min(MAX_AUTO_REWIND_STEPS, Math.max(1, Number(parsed.steps) || 2));

  try {
    await hc.send(boundTarget, '/rewind', { force: true });
    await sleepFn(1200);
    const menuSnap = await hc.read(boundTarget, 30);
    if (!REWIND_MENU_RE.test(menuSnap?.text || '')) {
      await hc.keys(boundTarget, ['esc']).catch(() => {});
      return `未能确认 \`${boundTarget}\` 打开 \`Rewind Conversation\` 菜单，已发送 Esc 取消，未改动对话历史。`;
    }

    const navKeys = [...Array(steps).fill('up'), 'enter'];
    await hc.keys(boundTarget, navKeys);
    await sleepFn(1000);
    // Antigravity pre-fills the rewound turn's prompt in the input box; clear it cleanly.
    await hc.keys(boundTarget, ['ctrl+u']);
    await sleepFn(500);

    if (watermarkStore?.write) {
      await watermarkStore
        .write(boundTarget, {
          media400State: {
            consecutiveCount: 0,
            alerted: false,
            lastErrorStatusMs: null,
            firstErrorTurn: null,
            lastErrorSnippet: '',
          },
        })
        .catch(() => {});
    }

    const probeText = '已回退清理坏媒体，请只回复「已恢复待命」，不要执行命令或修改任何文件。';
    const probeRes = await hc.send(boundTarget, probeText, { wait: true, timeout: 45 });
    const postInfo = await hc.get(boundTarget).catch(() => null);
    const postState = postInfo?.status?.state || probeRes?.wait?.status || '';
    const postMsg = postInfo?.status?.msg || '';

    if (postState === 'error' && isMedia400ErrorText(postMsg)) {
      return `已原地回退 \`${boundTarget}\`（${steps} 步），但轻探针仍报媒体 400（可能坏媒体在更早回合）；可继续发 \`!switch agy --fresh\` 或手动再多退几步。`;
    }

    return `已原地回退 \`${boundTarget}\` ${steps} 个回合（未改动任何代码文件）并完成轻探针验证，当前状态为 \`${postState || 'idle'}\`，可以直接继续对话。`;
  } catch (err) {
    return `执行 \`/rewind\` 失败：${err.message}`;
  }
}
