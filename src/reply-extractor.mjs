const CHROME_LINE_PATTERNS = [
  /^[─━═\-]{10,}$/,
  /^[─━═\-]{10,}\s+.{1,48}\s+[─━═\-]+$/,
  /^[─━═\-\s]*Conversation compacted[─━═\-\s]*$/i,
  /^\?\s+for shortcuts\b/i,
  /^\[hc\]\s+(incomplete|only its screen):/i,
  /^(auto|plan|accept-edits)\s+·\s+/i,
  /^esc to cancel\b/i,
  /^⏵⏵\s+bypass permissions/i,
  /^Auto mode:.*shift\+tab to cycle/i,
  /^Press up to edit queued messages\b/i,
  /^✔\s+Update installed\b/i,
  /^✻\s+\w+\s+for\s+/i,
  /^●\s*\[\d{2}:\d{2}:\d{2}\].*\brunning\s*$/i,
  /^●\s+Agent\([^)]+\)\s+·\s+.*(?:\d+[smh]|running|waiting|idle)\s*$/i,
  /^\d+\s+artifacts?\s*·\s*\/artifact\s+to\s+review\b/i,
  /^[>❯›]\s*$/,
];

const ACTIVE_SPINNER_RE = /^\s*(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s+\S|[✻✽✶✢✳·]\s+\S+…)/;
const ACTIVE_INTERRUPT_FOOTER_RE = /\besc to interrupt\b/i;
const DIVIDER_LINE_RE = /^[─━═\-]{10,}(?:\s+.{1,48}\s+[─━═\-]+)?$/;

function isChromeLine(line) {
  const trimmed = line.trim();
  return CHROME_LINE_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Strip bottom TUI chrome (prompt box, ghost suggestion inside the input box,
 * shortcut footer, Claude Code update/duration footers, [hc] notes) from hc read text.
 */
export function stripTrailingChrome(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let poppedBottomDivider = false;
  let sawQueuedFooter = false;

  while (lines.length > 0) {
    const last = lines[lines.length - 1];
    const trimmed = last.trim();

    // Handle narrow-width wrapped status footer: `auto · Gemini 4 Neon · xhigh · 3 task(s) · /\ntasks`
    if (
      (trimmed === 'tasks' || trimmed === '/tasks') &&
      lines.length >= 2 &&
      /^(?:auto|plan|accept-edits)\s+·\s+.*\btask\(s\)/i.test(lines[lines.length - 2].trim())
    ) {
      lines.pop();
      lines.pop();
      continue;
    }

    if (trimmed === '' || isChromeLine(last)) {
      if (DIVIDER_LINE_RE.test(trimmed)) {
        poppedBottomDivider = true;
      }
      if (/^Press up to edit queued messages\b/i.test(trimmed)) {
        sawQueuedFooter = true;
      }
      lines.pop();
      continue;
    }

    // Strip trailing queued incoming message block (e.g. `▸ <hc from="...">... (alt+m to send immediately)`)
    // rendered above `Press up to edit queued messages` at the bottom of the terminal UI.
    if (sawQueuedFooter || /\(alt\+m to send immediately\)\s*$/i.test(trimmed)) {
      let topQueuedIdx = -1;
      for (let i = lines.length - 1; i >= 0; i--) {
        const t = lines[i].trim();
        if (t === '' || DIVIDER_LINE_RE.test(t) || isChromeLine(lines[i])) {
          break;
        }
        if (/^[>❯›]\s+/.test(t) || /^[●○⏺✻]\s+/.test(t)) {
          break;
        }
        if (/^▸\s+/.test(t)) {
          topQueuedIdx = i;
        }
      }
      if (topQueuedIdx !== -1) {
        lines.length = topQueuedIdx;
        sawQueuedFooter = false;
        continue;
      }
      sawQueuedFooter = false;
    }

    // Claude Code renders a ghost autocomplete prompt suggestion right inside the bottom
    // input box: `──── <name> ─\n❯ <suggestion>\n────`. Strip it when sandwiched between
    // a bottom divider and an immediately preceding divider line!
    if (poppedBottomDivider && /^[>❯›]\s+\S/.test(trimmed)) {
      let prevIdx = lines.length - 2;
      while (prevIdx >= 0 && lines[prevIdx].trim() === '') prevIdx--;
      if (prevIdx >= 0 && DIVIDER_LINE_RE.test(lines[prevIdx].trim())) {
        lines.pop();
        poppedBottomDivider = false;
        continue;
      }
    }

    break;
  }
  return lines;
}

function stripLeadingEchoedPrompt(lines, sentText) {
  const out = [...lines];
  while (out.length > 0 && (out[0].trim() === '' || isChromeLine(out[0]))) {
    out.shift();
  }
  const sentCompact = String(sentText || '').replace(/\s+/g, '');
  if (!sentCompact || out.length === 0) return out;

  const firstTrimmed = out[0].trim();
  const withoutPrefix = firstTrimmed.replace(/^[>❯›]\s*/, '');
  const firstLineCompact = withoutPrefix.replace(/\s+/g, '');

  // Sequential cursor match: terminal line-wrapping emits `sentCompact` strictly in order,
  // regardless of CJK double-width wrapping, blank lines, or 1-character wrap fragments.
  const firstLineMatches =
    firstLineCompact.length > 0 &&
    (sentCompact.startsWith(firstLineCompact) ||
      (firstTrimmed !== withoutPrefix &&
        firstLineCompact.length >= Math.min(8, sentCompact.length) &&
        sentCompact.startsWith(firstLineCompact.slice(0, Math.min(16, firstLineCompact.length)))));

  if (firstLineMatches) {
    let cursor = sentCompact.startsWith(firstLineCompact)
      ? firstLineCompact.length
      : Math.min(firstLineCompact.length, sentCompact.length);
    out.shift();

    const sentLines = String(sentText || '').split('\n').length;
    let guard = Math.max(sentLines * 6 + 20, Math.ceil(sentCompact.length / 8) + 30, 80);
    while (out.length > 0 && cursor < sentCompact.length && guard > 0) {
      const cur = out[0].trim();
      if (isChromeLine(cur)) {
        out.shift();
        break;
      }
      if (cur === '') {
        // Still inside multi-paragraph echoed prompt; skip blank line and continue matching
        out.shift();
        guard--;
        continue;
      }
      if (/^[●○▸⏺✻]/.test(cur)) break;

      const curCompact = cur.replace(/\s+/g, '');
      const remaining = sentCompact.slice(cursor);
      if (curCompact.length > 0 && remaining.startsWith(curCompact)) {
        cursor += curCompact.length;
        out.shift();
        guard--;
        continue;
      }
      // Handle rare case where terminal inserted/normalized a bullet or small prefix inside wrapped line
      const subIdx = curCompact.length >= 6 ? remaining.indexOf(curCompact) : -1;
      if (subIdx >= 0 && subIdx <= 8) {
        cursor += subIdx + curCompact.length;
        out.shift();
        guard--;
        continue;
      }
      break;
    }
  }
  return out;
}

/**
 * Extract only the newly produced response lines from a terminal screen/history diff.
 */
export function extractNewReply({
  beforeText = '',
  afterText = '',
  sentText = '',
  beforeStatusMsg = '',
  afterStatusMsg = '',
}) {
  const beforeLines = stripTrailingChrome(beforeText);
  const afterLines = stripTrailingChrome(afterText);

  let sliceStart = -1;

  // 1. Prefer the last explicit terminal prompt line (> / ❯ / ›) matching sentText.
  //    This works even when two consecutive turns produce identical replies AND cannot match
  //    normal reply prose that quotes the user's prompt.
  const firstSentLine = String(sentText || '')
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (firstSentLine) {
    const firstCompact = firstSentLine.replace(/\s+/g, '');
    const minAnchorLen = Math.min(12, firstCompact.length);
    for (let i = afterLines.length - 1; i >= 0; i--) {
      const trimmed = afterLines[i].trim();
      if (/^[>❯›]\s+/.test(trimmed)) {
        const bodyCompact = trimmed.replace(/^[>❯›]\s+/, '').replace(/\s+/g, '');
        if (
          bodyCompact.length >= minAnchorLen &&
          (firstCompact.startsWith(bodyCompact) ||
            bodyCompact.startsWith(firstCompact.slice(0, Math.min(16, firstCompact.length))))
        ) {
          sliceStart = i;
          break;
        }
      }
    }
  }

  // 2. Fallback for TUIs without a > / ❯ / › prompt prefix:
  //    align the trailing non-chrome tail of beforeLines inside afterLines (preferring a match
  //    that actually has new content after it).
  if (sliceStart === -1) {
    const nonEmptyBefore = beforeLines.filter((l) => l.trim() !== '' && !isChromeLine(l));
    if (nonEmptyBefore.length > 0) {
      for (const tailSize of [Math.min(4, nonEmptyBefore.length), Math.min(2, nonEmptyBefore.length), 1]) {
        const tail = nonEmptyBefore.slice(-tailSize).map((l) => l.trim());
        for (let i = afterLines.length - 2; i >= 0; i--) {
          if (afterLines[i].trim() !== tail[tail.length - 1]) continue;
          let matched = true;
          let ai = i - 1;
          for (let ti = tail.length - 2; ti >= 0; ti--) {
            while (ai >= 0 && (afterLines[ai].trim() === '' || isChromeLine(afterLines[ai]))) {
              ai--;
            }
            if (ai < 0 || afterLines[ai].trim() !== tail[ti]) {
              matched = false;
              break;
            }
            ai--;
          }
          if (matched) {
            sliceStart = i + 1;
            break;
          }
        }
        if (sliceStart !== -1) break;
      }
    }
  }

  let candidateLines = sliceStart >= 0 ? afterLines.slice(sliceStart) : [];
  candidateLines = stripLeadingEchoedPrompt(candidateLines, sentText);

  candidateLines = candidateLines.filter((line) => !isChromeLine(line));
  while (candidateLines.length > 0 && candidateLines[0].trim() === '') {
    candidateLines.shift();
  }
  while (candidateLines.length > 0 && candidateLines[candidateLines.length - 1].trim() === '') {
    candidateLines.pop();
  }

  // Trim verbose thought lines, tool-run/timer chrome ("● Ran (...)", "○ Scheduling 1 timer ...",
  // "… N more actions …", "... (ctrl+o to expand)", and active spinners) when real prose exists.
  const proseOnly = candidateLines.filter(
    (line) =>
      !/^\s*[○●⏺]\s+.*\(ctrl\+o to expand\)\s*$/i.test(line) &&
      !/^\s*[○▸]\s+(?:Thought for|Running|Scheduling|Waiting|Checking|Searching|Reading|Writing|Editing|Updating|Exploring|Spawning)\b/i.test(line) &&
      !/^\s*[●⏺]\s+(?:Ran|Explored|Read|Edited|Updated|Spawned|Scheduled|Created|Deleted|Wrote|Checked|Searched|Fetched|Killed|Built)\b/.test(line) &&
      !/^\s*…\s+\d+\s+more\s+actions\b/i.test(line) &&
      !ACTIVE_SPINNER_RE.test(line)
  );
  const hasRealContent = proseOnly.some((line) => line.trim() !== '');

  const finalLines = hasRealContent ? proseOnly : candidateLines;

  // Strip uniform TUI left margin (e.g. agy's 2-space indent) so Markdown nested lists
  // and prose do not get mis-rendered as indented code blocks in Kylon.
  const nonEmptyIndents = finalLines
    .filter((line) => line.trim() !== '')
    .map((line) => line.match(/^[ ]*/)[0].length);
  const commonIndent = nonEmptyIndents.length > 0 ? Math.min(...nonEmptyIndents) : 0;
  const dedentedLines = commonIndent > 0
    ? finalLines.map((line) => (line.trim() === '' ? '' : line.slice(commonIndent)))
    : finalLines;

  const cleaned = dedentedLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (cleaned) {
    return cleaned;
  }

  // 3. Fallback to OSC 7501 status message if updated
  const newStatus = String(afterStatusMsg || '').trim();
  if (newStatus && newStatus !== String(beforeStatusMsg || '').trim()) {
    return newStatus;
  }

  return '';
}

function approxDisplayWidth(str = '') {
  let width = 0;
  for (const ch of String(str)) {
    width += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  }
  return width;
}

/**
 * Extract the latest completed turn's reply from terminal history (for `!last` catch-up
 * and `herdr-watchd` async-wakeup tracking). Collects the full multi-line wrapped prompt
 * block (not just line 1) so continuation lines never leak into the extracted reply.
 */
export function extractLatestTurnReply(afterText = '', afterStatusMsg = '') {
  const afterLines = stripTrailingChrome(afterText);
  let lastPromptIdx = -1;
  for (let i = afterLines.length - 1; i >= 0; i--) {
    const trimmed = afterLines[i].trim();
    if (/^[>❯›]\s+/.test(trimmed)) {
      lastPromptIdx = i;
      break;
    }
  }
  if (lastPromptIdx === -1) {
    return String(afterStatusMsg || '').trim();
  }

  // Reconstruct the full echoed user prompt block starting at `lastPromptIdx`.
  // Guard against synthetic/minimal screens with no blank line or tool marker between
  // a short prompt and its reply (e.g. `> 下一步\n  过门已全绿落进 main。`): only absorb
  // candidate continuation lines when they are followed by a separator (blank line,
  // chrome, or tool/thought marker), OR when line 1 actually wrapped near terminal
  // width / begins an inbound attachment note.
  const firstPromptLine = afterLines[lastPromptIdx].trim().replace(/^[>❯›]\s+/, '').trim();
  const promptLines = [firstPromptLine];
  const candidateContinuation = [];
  let i = lastPromptIdx + 1;
  while (i < afterLines.length) {
    const cur = afterLines[i].trim();
    if (cur === '' || isChromeLine(cur) || /^[●○▸⏺✻]/.test(cur)) {
      // If a blank line is immediately followed by our echoed inbound attachment block, include it too
      if (cur === '') {
        let peek = i + 1;
        while (peek < afterLines.length && afterLines[peek].trim() === '') peek++;
        if (peek < afterLines.length && /^\[[^\]]+随本条消息附带了\s+\d+\s+个文件/.test(afterLines[peek].trim())) {
          i = peek;
          candidateContinuation.push(afterLines[i].trim());
          i++;
          continue;
        }
      }
      break;
    }
    candidateContinuation.push(cur);
    i++;
  }

  const hasSeparatorAfter = i < afterLines.length;
  const looksWrappedOrAttachment =
    approxDisplayWidth(firstPromptLine) >= 50
    || (candidateContinuation.length > 0 && /^\[[^\]]+随本条消息附带了\s+\d+\s+个文件/.test(candidateContinuation[0]));

  if (candidateContinuation.length > 0 && (hasSeparatorAfter || looksWrappedOrAttachment)) {
    promptLines.push(...candidateContinuation);
  }

  return extractNewReply({
    beforeText: '',
    afterText,
    sentText: promptLines.join('\n'),
    beforeStatusMsg: '',
    afterStatusMsg,
  });
}

/**
 * Inspect raw terminal screen text to see if the foreground agent is actively spinning
 * (thinking / executing a foreground tool) vs idling on background subagents/tasks.
 */
export function hasActiveForegroundSpinner(rawScreenText = '') {
  const lines = String(rawScreenText || '').replace(/\r\n/g, '\n').split('\n');
  // Look at the bottom ~18 lines where TUI spinners or "esc to interrupt/cancel" appear
  const tail = lines.slice(-18);
  return tail.some((line) => ACTIVE_SPINNER_RE.test(line) || ACTIVE_INTERRUPT_FOOTER_RE.test(line));
}

/**
 * True when the TUI footer has returned to an idle input prompt with no active foreground
 * spinner or interrupt hint — proving the foreground turn is done even if `hc get` still
 * reports `status.state === 'working'` due to background shells/subagents/tasks.
 * Works across Antigravity (`? for shortcuts`), Claude Code (`bypass permissions` /
 * `shift+tab to cycle`), and generic divider-boxed prompt TUIs.
 */
export function isForegroundPromptIdle(rawScreenText = '') {
  if (hasActiveForegroundSpinner(rawScreenText)) return false;
  const lines = String(rawScreenText || '').replace(/\r\n/g, '\n').split('\n');
  const tail = lines.slice(-12).map((l) => l.trim()).filter(Boolean);
  const hasEscToCancel = tail.some((l) => /\besc to (?:cancel|interrupt)\b/i.test(l));
  if (hasEscToCancel) return false;

  // Antigravity (`agy`) idle footer
  if (tail.some((l) => /^\?\s+for shortcuts\b/i.test(l))) {
    return true;
  }
  // Claude Code idle footer (e.g. `⏵⏵ bypass permissions on · 3 background tasks · ↓ to manage` or `shift+tab to cycle`)
  if (tail.some((l) => /^⏵⏵\s+bypass permissions\b/i.test(l) || /\bshift\+tab to cycle\b/i.test(l))) {
    return true;
  }
  // Generic TUI idle input box: divider -> prompt (`>` / `❯` / `›`) -> divider at the bottom with no spinner
  for (let i = tail.length - 1; i >= 2; i--) {
    if (DIVIDER_LINE_RE.test(tail[i]) && /^[>❯›](?:\s|$)/.test(tail[i - 1]) && DIVIDER_LINE_RE.test(tail[i - 2])) {
      return true;
    }
  }
  return false;
}

/**
 * Extract only the newly appended prose after `lastDeliveredText` within a multi-phase turn
 * (e.g., when a background subagent finishes 8 minutes later and Chief appends a progress update).
 */
export function extractDeltaAfterDelivered(fullReply = '', lastDeliveredText = '') {
  const full = String(fullReply || '').trim();
  const prev = String(lastDeliveredText || '').trim();
  if (!full) return '';
  if (!prev) return full;
  if (full === prev) return '';

  const exactIdx = full.lastIndexOf(prev);
  if (exactIdx !== -1) {
    return full.slice(exactIdx + prev.length).trim();
  }
  if (prev.includes(full)) {
    return '';
  }

  // Fallback for clipped scrollback continuations: match the last non-empty anchor line of `prev`
  // inside `full` ONLY when `full`'s lines up to that anchor actually overlap `prev`.
  // This prevents two distinct turns that share a closing tagline (e.g. "现在没有要你做的。")
  // from falsely matching at the last line and swallowing the entire new reply.
  const prevAllLines = prev.split('\n').map((l) => l.trim()).filter(Boolean);
  const prevLines = prevAllLines.filter((l) => l.length >= 6);
  const fullLines = full.split('\n');
  if (prevLines.length > 0) {
    const prevAllLineSet = new Set(prevAllLines);
    const prevLineSet = new Set(prevLines);
    const anchor = prevLines[prevLines.length - 1];
    for (let i = fullLines.length - 1; i >= 0; i--) {
      if (fullLines[i].trim() !== anchor) continue;
      const prefixAllLines = fullLines
        .slice(0, i + 1)
        .map((l) => l.trim())
        .filter(Boolean);
      const prefixLines = prefixAllLines.filter((l) => l.length >= 6);
      const suffix = fullLines.slice(i + 1).join('\n').trim();
      const hasDistinctPrefixLine = prefixAllLines.some((l) => !prevAllLineSet.has(l));
      if (!suffix && hasDistinctPrefixLine) {
        continue;
      }
      const matchedCount = prefixLines.filter((l) => prevLineSet.has(l)).length;
      const requiredMatches = prefixLines.length >= 2 && prevLines.length >= 2 ? 2 : 1;
      if (matchedCount >= requiredMatches && matchedCount / Math.max(1, prefixLines.length) >= 0.5) {
        return suffix;
      }
    }
  }

  return full;
}
