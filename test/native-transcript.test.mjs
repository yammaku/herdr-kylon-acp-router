import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseAgyTranscriptTail,
  parseCodexTranscriptTail,
  readAgyTurnReplyWithMeta,
  readCodexTurnReplyWithMeta,
  readNativeTurnReplyWithMeta,
  readNativeTurnsSinceWatermark,
} from '../src/native-transcript.mjs';
import { parseClaudeTranscriptTail } from '../src/claude-transcript.mjs';
import { extractDeltaAfterDelivered } from '../src/reply-extractor.mjs';
import { createWatermarkStore, getKnownTranscriptPath, hashText } from '../src/watermark-store.mjs';

test('parseAgyTranscriptTail handles sentText turns, tool narration filtering, peer USER_INPUT isolation, and SYSTEM_MESSAGE wakeups', () => {
  const lines = [
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-12-14T10:00:00Z',
      content: '<USER_REQUEST>\nSummarize build status and table\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: '2026-12-14T10:00:02Z',
      content: 'Checking build logs...',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
    }),
    JSON.stringify({
      type: 'GENERIC',
      source: 'MODEL',
      created_at: '2026-12-14T10:00:05Z',
      content: 'huge raw command output',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: '2026-12-14T10:00:08Z',
      content: '| Check | Result |\n| --- | --- |\n| Unit | Pass |',
    }),
    // Peer message arrives later without a reply yet
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-12-14T10:01:00Z',
      content: '<USER_REQUEST>\n<hc from="t2 peer">FYI sync finished</hc>\n</USER_REQUEST>',
    }),
  ].join('\n');

  const withSent = parseAgyTranscriptTail(lines, {
    sentText: 'Summarize build status and table',
    requireSettled: true,
  });
  assert.equal(withSent.foundUserTurn, true);
  assert.equal(withSent.settled, true);
  assert.equal(withSent.reply, '| Check | Result |\n| --- | --- |\n| Unit | Pass |');
  assert.ok(!withSent.reply.includes('Checking build logs'));

  // Without sentText (`!last` / async wakeup): skips unanswered trailing USER_INPUT and returns latest completed reply
  const latest = parseAgyTranscriptTail(lines);
  assert.equal(latest.foundUserTurn, true);
  assert.equal(latest.settled, true);
  assert.equal(latest.reply, '| Check | Result |\n| --- | --- |\n| Unit | Pass |');

  // Unsettled mid-tool turn must NOT satisfy requireSettled: true
  const unsettledLines = [
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-12-14T10:05:00Z',
      content: '<USER_REQUEST>\nRun migration check\n</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: '2026-12-14T10:05:02Z',
      content: 'Running check now...',
      tool_calls: [{ name: 'run_command' }],
    }),
    JSON.stringify({
      type: 'GENERIC',
      source: 'MODEL',
      created_at: '2026-12-14T10:05:04Z',
      content: 'stdout...',
    }),
  ].join('\n');
  const midTool = parseAgyTranscriptTail(unsettledLines, {
    sentText: 'Run migration check',
    requireSettled: true,
  });
  assert.equal(midTool.settled, false);
  assert.equal(midTool.reply, '');

  // SYSTEM_MESSAGE subagent wakeup produces a clean reply with no sentText
  const wakeupLines = [
    ...lines.split('\n'),
    JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      created_at: '2026-12-14T10:02:00Z',
      content: '<SYSTEM_MESSAGE>Background subagent completed</SYSTEM_MESSAGE>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: '2026-12-14T10:02:05Z',
      content: 'Subagent finished: all 4 benchmarks passed.',
    }),
  ].join('\n');
  const wakeupRes = parseAgyTranscriptTail(wakeupLines);
  assert.equal(wakeupRes.foundUserTurn, true);
  assert.equal(wakeupRes.settled, true);
  assert.equal(wakeupRes.reply, 'Subagent finished: all 4 benchmarks passed.');
});

test('readAgyTurnReplyWithMeta prefers transcript_full.jsonl, isolates concurrent sessions in same repo, and handles /clear cache refresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-native-agy-'));
  try {
    const brainRoot = join(dir, 'brain');
    const wmStore = createWatermarkStore(join(dir, 'watermarks'));
    const uuidA = '11111111-1111-4111-8111-111111111111';
    const uuidB = '22222222-2222-4222-8222-222222222222';
    const uuidB2 = '33333333-3333-4333-8333-333333333333';

    const logsA = join(brainRoot, uuidA, '.system_generated', 'logs');
    const logsB = join(brainRoot, uuidB, '.system_generated', 'logs');
    const logsB2 = join(brainRoot, uuidB2, '.system_generated', 'logs');
    await mkdir(logsA, { recursive: true });
    await mkdir(logsB, { recursive: true });
    await mkdir(logsB2, { recursive: true });

    const longFullReplyA = 'ALPHA_FULL_MARKDOWN_REPORT ' + 'x'.repeat(2400) + ' END_ALPHA';
    // Compact transcript is truncated; full transcript has complete content
    await writeFile(
      join(logsA, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-12-14T08:00:00Z',
          content: '<USER_REQUEST>\nAudit alpha pipeline\n</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-14T08:00:05Z',
          content: 'ALPHA_TRUNCATED...',
          truncated_fields: ['content'],
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    await writeFile(
      join(logsA, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-12-14T08:00:00Z',
          content: '<USER_REQUEST>\nAudit alpha pipeline\n</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-14T08:00:05Z',
          content: longFullReplyA,
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    // Second concurrent agy session in the EXACT SAME cwd started later without `--resume`
    const betaCreatedMs = Date.parse('2026-12-14T09:00:00Z');
    await writeFile(
      join(logsB, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-12-14T09:00:02Z',
          content: '<USER_REQUEST>\nDraft beta launch checklist for /tmp/demo-repo\n</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-14T09:00:10Z',
          content: 'BETA_CLEAN_MARKDOWN_REPLY: 1. Build 2. Verify',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const infoA = {
      name: 'alpha-chief',
      cwd: '/tmp/demo-repo',
      created_ms: Date.parse('2026-12-14T07:59:50Z'),
      argv: ['agy', '--model', 'gemini-4-neon-xhigh', '--resume', uuidA],
      status: { app: 'antigravity', state: 'done', msg: 'done' },
      status_ms: Date.parse('2026-12-14T08:00:06Z'),
    };
    const infoB = {
      name: 'beta-chief',
      cwd: '/tmp/demo-repo',
      created_ms: betaCreatedMs,
      argv: ['agy', '--model', 'gemini-4-neon-xhigh'],
      status: { app: 'antigravity', state: 'done', msg: 'ready' },
      status_ms: Date.parse('2026-12-14T09:00:11Z'),
    };

    const resA = await readAgyTurnReplyWithMeta(infoA, { brainRoot, flushRetryMs: 0 });
    assert.equal(resA.reply, longFullReplyA);
    assert.ok(resA.transcriptPath.endsWith('transcript_full.jsonl'));

    const resB = await readAgyTurnReplyWithMeta(infoB, {
      sentText: 'Draft beta launch checklist for /tmp/demo-repo',
      brainRoot,
      flushRetryMs: 0,
    });
    assert.equal(resB.reply, 'BETA_CLEAN_MARKDOWN_REPLY: 1. Build 2. Verify');
    assert.ok(resB.transcriptPath.includes(uuidB));

    // Cache beta's transcript path in watermarkStore -> subsequent no-sentText `!last` uses cached path cleanly
    await wmStore.markDelivered('beta-chief', {
      turn: 1,
      statusMs: infoB.status_ms,
      deliveredReply: resB.reply,
      transcriptPath: resB.transcriptPath,
      transcriptCreatedMs: infoB.created_ms,
    });
    const wmB = await wmStore.read('beta-chief');
    const cachedPath = getKnownTranscriptPath(wmB, infoB);
    assert.equal(cachedPath, resB.transcriptPath);

    const resBCached = await readAgyTurnReplyWithMeta(infoB, {
      brainRoot,
      knownTranscriptPath: cachedPath,
      flushRetryMs: 0,
    });
    assert.equal(resBCached.reply, 'BETA_CLEAN_MARKDOWN_REPLY: 1. Build 2. Verify');

    // Simulate `/clear` inside beta-chief creating uuidB2: cached path does not contain new sentText,
    // so resolver automatically refreshes to uuidB2!
    await writeFile(
      join(logsB2, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-12-14T09:10:00Z',
          content: '<USER_REQUEST>\nFresh post-clear architecture review\n</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-14T09:10:06Z',
          content: 'POST_CLEAR_REPLY_OK',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const resBRefreshed = await readAgyTurnReplyWithMeta(infoB, {
      sentText: 'Fresh post-clear architecture review',
      brainRoot,
      knownTranscriptPath: cachedPath,
      flushRetryMs: 0,
    });
    assert.equal(resBRefreshed.reply, 'POST_CLEAR_REPLY_OK');
    assert.ok(resBRefreshed.transcriptPath.includes(uuidB2));

    // Restarted session with different created_ms invalidates old watermark cache
    assert.equal(getKnownTranscriptPath(wmB, { ...infoB, created_ms: betaCreatedMs + 99999 }), '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseCodexTranscriptTail and readNativeTurnReplyWithMeta handle Codex final_answer, commentary filtering, and unknown fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-native-codex-'));
  try {
    const sessionsRoot = join(dir, 'codex-sessions', '2026', '12', '14');
    await mkdir(sessionsRoot, { recursive: true });
    const rolloutPath = join(sessionsRoot, 'rollout-2026-12-14T09-00-00-44444444-4444-4444-8444-444444444444.jsonl');

    const lines = [
      JSON.stringify({
        timestamp: '2026-12-14T09:00:00Z',
        type: 'session_meta',
        payload: { id: '44444444-4444-4444-8444-444444444444', cwd: '/tmp/codex-repo', timestamp: '2026-12-14T09:00:00Z' },
      }),
      JSON.stringify({
        timestamp: '2026-12-14T09:00:01Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<environment_context><cwd>/tmp/codex-repo</cwd></environment_context>' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-14T09:00:02Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Inspect API pagination edge cases' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-14T09:00:04Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          phase: 'commentary',
          content: [{ type: 'output_text', text: 'Reading route handlers...' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-14T09:00:08Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: 'Found 2 cursor boundary bugs and added regression tests.' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-14T09:00:08Z',
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          last_agent_message: 'Found 2 cursor boundary bugs and added regression tests.',
        },
      }),
    ].join('\n');

    await writeFile(rolloutPath, lines + '\n', 'utf8');

    const parsed = parseCodexTranscriptTail(lines, {
      sentText: 'Inspect API pagination edge cases',
      requireSettled: true,
    });
    assert.equal(parsed.foundUserTurn, true);
    assert.equal(parsed.settled, true);
    assert.equal(parsed.reply, 'Found 2 cursor boundary bugs and added regression tests.');

    const codexInfo = {
      name: 'codex-worker',
      cwd: '/tmp/codex-repo',
      created_ms: Date.parse('2026-12-14T08:59:55Z'),
      argv: ['codex', '-m', 'gpt-6.3-astra'],
      status: { app: 'codex', state: 'done', msg: 'done' },
      status_ms: Date.parse('2026-12-14T09:00:09Z'),
    };
    const codexRes = await readNativeTurnReplyWithMeta(codexInfo, {
      sentText: 'Inspect API pagination edge cases',
      codexSessionsRoot: join(dir, 'codex-sessions'),
      flushRetryMs: 0,
    });
    assert.equal(codexRes.provider, 'codex');
    assert.equal(codexRes.reply, 'Found 2 cursor boundary bugs and added regression tests.');
    assert.equal(codexRes.transcriptPath, rolloutPath);

    // Unknown CLI cleanly returns empty string so callers fall back to screen extraction
    const unknownRes = await readNativeTurnReplyWithMeta({
      name: 'custom-agent',
      argv: ['aider'],
      status: { app: 'aider', state: 'done' },
    });
    assert.equal(unknownRes.provider, 'unknown');
    assert.equal(unknownRes.reply, '');
    assert.equal(unknownRes.transcriptPath, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseClaudeTranscriptTail filters mid-tool stop_reason=tool_use narrations and keeps only final end_turn replies', () => {
  const lines = [
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-15T01:20:00Z',
      message: { role: 'user', content: 'Morning status update please' },
    }),
    // Pre-tool narration split across two JSONL lines sharing message.id (stop_reason=tool_use)
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-15T01:20:05Z',
      message: {
        id: 'msg_pre1',
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [{ type: 'text', text: 'First I will check the campaign notes.' }],
      },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-15T01:20:06Z',
      message: {
        id: 'msg_pre1',
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/tmp/notes.md' } }],
      },
    }),
    // Pre-tool narration where line 1 had null stop_reason and line 2 of same message.id carries tool_use
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-15T01:20:10Z',
      message: {
        id: 'msg_pre2',
        role: 'assistant',
        stop_reason: null,
        content: [{ type: 'text', text: 'Now I will inspect the latest build status.' }],
      },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-15T01:20:11Z',
      message: {
        id: 'msg_pre2',
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git status' } }],
      },
    }),
    // Final answer (stop_reason=end_turn, no tool_use)
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-15T01:20:30Z',
      message: {
        id: 'msg_final',
        role: 'assistant',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'All overnight fixes merged cleanly. Ready for your review.' }],
      },
    }),
  ];

  // While still mid-tool (before msg_final): requireSettled=true must return empty instead of narration
  const midTurn = parseClaudeTranscriptTail(lines.slice(0, 5).join('\n'), {
    sentText: 'Morning status update please',
    requireSettled: true,
  });
  assert.equal(midTurn.settled, false);
  assert.equal(midTurn.reply, '');

  // Finished turn: drops all pre-tool narrations and returns only msg_final
  const finished = parseClaudeTranscriptTail(lines.join('\n'), {
    sentText: 'Morning status update please',
  });
  assert.equal(finished.foundUserTurn, true);
  assert.equal(finished.settled, true);
  assert.equal(finished.reply, 'All overnight fixes merged cleanly. Ready for your review.');
  assert.doesNotMatch(finished.reply, /campaign notes|latest build status/);
});

test('readAgyTurnReplyWithMeta distinguishes matched mid-tool turn (foundUserTurn=true) from missing prompt (foundUserTurn=false)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'herdr-agy-found-'));
  try {
    const convDir = join(root, 'aaaa1111-bbbb-cccc-dddd-eeee22223333', '.system_generated', 'logs');
    await mkdir(convDir, { recursive: true });
    const fullLog = join(convDir, 'transcript_full.jsonl');

    const lines = [
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        created_at: '2026-12-17T07:35:00Z',
        content: '<USER_REQUEST>\nStart the three foundation tasks\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-17T07:45:00Z',
        content: 'Previous settled update delivered already.',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-17T08:02:00Z',
        content: 'All 3 foundation tasks passed review and PR #2416 is open.',
      }),
    ];
    await writeFile(fullLog, lines.join('\n') + '\n', 'utf8');

    const info = {
      status: { app: 'antigravity', state: 'working' },
      cwd: '/Volumes/Dev/code/Eva',
      foreground: {
        argv: ['agy', '--resume', 'aaaa1111-bbbb-cccc-dddd-eeee22223333'],
        cwd: '/Volumes/Dev/code/Eva',
      },
    };

    // Unmatched sentText (e.g. swallowed by transient CLI survey) -> foundUserTurn=false
    const unmatched = await readAgyTurnReplyWithMeta(info, {
      sentText: 'Swallowed follow-up message never recorded in transcript',
      requireSettled: true,
      brainRoot: root,
      knownTranscriptPath: fullLog,
    });
    assert.equal(unmatched.foundUserTurn, false);
    assert.equal(unmatched.settled, false);
    assert.equal(unmatched.reply, '');

    // Promptless fallback -> finds latest settled update cleanly
    const promptless = await readAgyTurnReplyWithMeta(info, {
      requireSettled: true,
      brainRoot: root,
      knownTranscriptPath: fullLog,
    });
    assert.equal(promptless.foundUserTurn, true);
    assert.equal(promptless.settled, true);
    assert.match(promptless.reply, /PR #2416/);

    // Now append a mid-tool PLANNER_RESPONSE -> matched turn reports foundUserTurn=true, settled=false
    lines.push(
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-17T08:03:00Z',
        content: 'Checking build status...',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'git status' } }],
      })
    );
    await writeFile(fullLog, lines.join('\n') + '\n', 'utf8');

    const midTool = await readAgyTurnReplyWithMeta(info, {
      sentText: 'Start the three foundation tasks',
      requireSettled: true,
      brainRoot: root,
      knownTranscriptPath: fullLog,
    });
    assert.equal(midTool.foundUserTurn, true);
    assert.equal(midTool.settled, false);
    assert.equal(midTool.reply, '');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('readAgy/Codex/Claude expand past 512 KiB instead of falling back to a trailing peer <hc from> turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-tail-expand-'));
  try {
    const sentPrompt = 'OK，我测试了一下 debug 版本，整理一下两段录屏里的问题和方案。';
    const bigProposalReply = '两段录屏和语音评论看完了。\n\n第一批（3 项快修）与第二批（原生化重做）：' + '方案细节'.repeat(400);
    const peerSyncPrompt = '<hc from="t15t backend-chief">防撞核对：两处不动区尾巴请确认零重叠</hc>';
    const peerSyncReply = '已与 backend-chief 完成防撞核对：100% 零重叠，等你对上面两批方案拍板后再开工。';
    const minTimestampMs = Date.parse('2026-12-28T01:54:50Z');

    // ~620 KiB of intermediate tool outputs so `sentPrompt` sits beyond the initial 512 KiB tail window
    const toolChunk = 'x'.repeat(65 * 1024);

    // 1. Antigravity
    const agyUuid = '77777777-7777-4777-8777-777777777777';
    const agyLogs = join(dir, 'brain', agyUuid, '.system_generated', 'logs');
    await mkdir(agyLogs, { recursive: true });
    const agyLines = [
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        created_at: '2026-12-28T01:54:57Z',
        content: `<USER_REQUEST>\n${sentPrompt}\n</USER_REQUEST>`,
      }),
      ...Array.from({ length: 10 }, (_, idx) =>
        JSON.stringify({
          step_index: 2 + idx,
          type: 'GENERIC',
          created_at: '2026-12-28T02:00:55Z',
          content: `file-${idx}\n${toolChunk}`,
        })
      ),
      JSON.stringify({
        step_index: 12,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-28T02:02:12Z',
        content: bigProposalReply,
      }),
      JSON.stringify({
        step_index: 13,
        type: 'USER_INPUT',
        created_at: '2026-12-28T02:03:25Z',
        content: `<USER_REQUEST>\n${peerSyncPrompt}\n</USER_REQUEST>`,
      }),
      JSON.stringify({
        step_index: 14,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-28T02:03:43Z',
        content: peerSyncReply,
      }),
    ];
    const agyFullPath = join(agyLogs, 'transcript_full.jsonl');
    await writeFile(agyFullPath, agyLines.join('\n') + '\n', 'utf8');

    const agyInfo = {
      name: 'ux-chief',
      cwd: '/Volumes/Dev/code/Eva',
      argv: ['agy', '--resume', agyUuid],
      status: { app: 'antigravity', state: 'done' },
      status_ms: Date.parse('2026-12-28T02:03:45Z'),
    };
    const agyRes = await readAgyTurnReplyWithMeta(agyInfo, {
      sentText: sentPrompt,
      minTimestampMs,
      brainRoot: join(dir, 'brain'),
      knownTranscriptPath: agyFullPath,
      flushRetryMs: 0,
    });
    assert.equal(agyRes.foundUserTurn, true);
    assert.equal(agyRes.settled, true);
    assert.equal(agyRes.reply, bigProposalReply);

    // 2. Codex
    const codexUuid = '88888888-8888-4888-8888-888888888888';
    const codexDir = join(dir, 'codex-sessions', '2026', '12', '28');
    await mkdir(codexDir, { recursive: true });
    const codexPath = join(codexDir, `rollout-2026-12-28T01-54-00-${codexUuid}.jsonl`);
    const codexLines = [
      JSON.stringify({
        timestamp: '2026-12-28T01:54:00Z',
        type: 'session_meta',
        payload: { id: codexUuid, cwd: '/Volumes/Dev/code/Eva', timestamp: '2026-12-28T01:54:00Z' },
      }),
      JSON.stringify({
        timestamp: '2026-12-28T01:54:57Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: sentPrompt },
      }),
      ...Array.from({ length: 10 }, (_, idx) =>
        JSON.stringify({
          timestamp: '2026-12-28T02:00:55Z',
          type: 'response_item',
          payload: { type: 'function_call_output', output: `out-${idx}\n${toolChunk}` },
        })
      ),
      JSON.stringify({
        timestamp: '2026-12-28T02:02:12Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: bigProposalReply }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-28T02:03:25Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: peerSyncPrompt },
      }),
      JSON.stringify({
        timestamp: '2026-12-28T02:03:43Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: peerSyncReply }],
        },
      }),
    ];
    await writeFile(codexPath, codexLines.join('\n') + '\n', 'utf8');

    const codexInfo = {
      name: 'codex-chief',
      cwd: '/Volumes/Dev/code/Eva',
      argv: ['codex', '--resume', codexUuid],
      status: { app: 'codex', state: 'done' },
      status_ms: Date.parse('2026-12-28T02:03:45Z'),
    };
    const codexRes = await readCodexTurnReplyWithMeta(codexInfo, {
      sentText: sentPrompt,
      minTimestampMs,
      sessionsRoot: join(dir, 'codex-sessions'),
      knownTranscriptPath: codexPath,
      flushRetryMs: 0,
    });
    assert.equal(codexRes.foundUserTurn, true);
    assert.equal(codexRes.settled, true);
    assert.equal(codexRes.reply, bigProposalReply);

    // 3. Claude Code
    const claudeUuid = '99999999-9999-4999-8999-999999999999';
    const claudeProjDir = join(dir, 'claude-projects', '-Volumes-Dev-code-Eva');
    await mkdir(claudeProjDir, { recursive: true });
    const claudePath = join(claudeProjDir, `${claudeUuid}.jsonl`);
    const claudeLines = [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-28T01:54:57Z',
        message: { role: 'user', content: sentPrompt },
      }),
      ...Array.from({ length: 10 }, (_, idx) =>
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-28T02:00:55Z',
          message: { role: 'user', content: [{ type: 'tool_result', content: `res-${idx}\n${toolChunk}` }] },
        })
      ),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-28T02:02:12Z',
        message: {
          id: 'msg_proposal',
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: bigProposalReply }],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-28T02:03:25Z',
        message: { role: 'user', content: peerSyncPrompt },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-28T02:03:43Z',
        message: {
          id: 'msg_peer',
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: peerSyncReply }],
        },
      }),
    ];
    await writeFile(claudePath, claudeLines.join('\n') + '\n', 'utf8');

    const claudeInfo = {
      name: 'claude-chief',
      cwd: '/Volumes/Dev/code/Eva',
      argv: ['claude', '--resume', claudeUuid],
      status: { app: 'claude-code', state: 'done' },
      status_ms: Date.parse('2026-12-28T02:03:45Z'),
    };
    const claudeRes = await readNativeTurnReplyWithMeta(claudeInfo, {
      sentText: sentPrompt,
      minTimestampMs,
      claudeProjectsRoot: join(dir, 'claude-projects'),
      claudeSessionsRoot: join(dir, 'claude-sessions'),
    });
    assert.equal(claudeRes.foundUserTurn, true);
    assert.equal(claudeRes.settled, true);
    assert.equal(claudeRes.reply, bigProposalReply);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractDeltaAfterDelivered never swallows distinct replies sharing a closing tagline and readNativeTurnsSinceWatermark catches all back-to-back turns across agy/codex/claude', async () => {
  // 1. Regression for the "现在没有要你做的。" black hole:
  const prevReply = '上一波已经通过大门并合进主干，收尾清理完毕。\n\n现在没有要你做的。';
  const nextReply = '写线进展非常顺利：六千八百多项核心单测已全绿，正排队等大门。\n\n现在没有要你做的。';
  assert.equal(extractDeltaAfterDelivered(nextReply, prevReply), nextReply);
  assert.equal(extractDeltaAfterDelivered('短句\n现在没有要你做的。', prevReply), '短句\n现在没有要你做的。');
  // Genuine scrollback continuation & clipped suffix still dedupe cleanly:
  assert.equal(
    extractDeltaAfterDelivered('Step 2: running build\nBuild succeeded cleanly.\nStep 3: all 88 tests passed.', 'Step 1: reading files\nStep 2: running build\nBuild succeeded cleanly.'),
    'Step 3: all 88 tests passed.'
  );
  assert.equal(
    extractDeltaAfterDelivered('Step 2: running build\nBuild succeeded cleanly.', 'Step 1: reading files\nStep 2: running build\nBuild succeeded cleanly.'),
    ''
  );

  const dir = await mkdtemp(join(tmpdir(), 'herdr-multi-turn-catchup-'));
  try {
    const t0 = '第四刀第四片已在本地完成写码并拉起双审。\n\n现在没有要你做的。';
    const t1 = '我已接手 #2705，完整根因、方案与 3 个待你拍板的点如下。';
    const t2 = '（异步小同步：首路复审已回报；以上 #2705 拍板项等你方便回复。）';
    const t3 = '（异步小同步：两路并行复审已收齐并交回写手；以上 #2705 拍板项等你随时回复。）';

    // Antigravity
    const agyUuid = 'abababab-1111-4111-8111-111111111111';
    const agyLogs = join(dir, 'brain', agyUuid, '.system_generated', 'logs');
    await mkdir(agyLogs, { recursive: true });
    const agyPath = join(agyLogs, 'transcript_full.jsonl');
    await writeFile(
      agyPath,
      [
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-29T02:16:18Z', content: '<USER_REQUEST>\npeer0\n</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-29T02:17:33Z', content: t0 }),
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-29T02:26:56Z', content: '<USER_REQUEST>\n#2705\n</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-29T02:27:40Z', content: t1 }),
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-29T02:28:30Z', content: '<USER_REQUEST>\n<hc from="t1v6">review1</hc>\n</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-29T02:28:45Z', content: t2 }),
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-29T02:28:53Z', content: '<USER_REQUEST>\n<hc from="t1x7">review2</hc>\n</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-29T02:29:32Z', content: t3 }),
      ].join('\n') + '\n',
      'utf8'
    );
    const agyBatch = await readNativeTurnsSinceWatermark(
      { cwd: '/Volumes/Dev/wt/rv-one-rule', argv: ['agy', '--resume', agyUuid], status: { app: 'antigravity', state: 'done' } },
      { afterReply: t0, afterReplyHash: hashText(t0), knownTranscriptPath: agyPath, agyBrainRoot: join(dir, 'brain') }
    );
    assert.equal(agyBatch.anchorMatched, true);
    assert.deepEqual(agyBatch.turns.map((x) => x.reply), [t1, t2, t3]);

    // Codex
    const codexUuid = 'cdcdcdcd-2222-4222-8222-222222222222';
    const codexDir = join(dir, 'codex', '2026', '12', '29');
    await mkdir(codexDir, { recursive: true });
    const codexPath = join(codexDir, `rollout-2026-12-29T02-00-00-${codexUuid}.jsonl`);
    await writeFile(
      codexPath,
      [
        JSON.stringify({ timestamp: '2026-12-29T02:00:00Z', type: 'session_meta', payload: { id: codexUuid, cwd: '/tmp/repo' } }),
        JSON.stringify({ timestamp: '2026-12-29T02:16:18Z', type: 'event_msg', payload: { type: 'user_message', message: 'peer0' } }),
        JSON.stringify({ timestamp: '2026-12-29T02:17:33Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: t0 }] } }),
        JSON.stringify({ timestamp: '2026-12-29T02:26:56Z', type: 'event_msg', payload: { type: 'user_message', message: '#2705' } }),
        JSON.stringify({ timestamp: '2026-12-29T02:27:40Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: t1 }] } }),
        JSON.stringify({ timestamp: '2026-12-29T02:28:53Z', type: 'event_msg', payload: { type: 'user_message', message: 'review2' } }),
        JSON.stringify({ timestamp: '2026-12-29T02:29:32Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: t3 }] } }),
      ].join('\n') + '\n',
      'utf8'
    );
    const codexBatch = await readNativeTurnsSinceWatermark(
      { cwd: '/tmp/repo', argv: ['codex', '--resume', codexUuid], status: { app: 'codex', state: 'done' } },
      { afterReply: t0, afterReplyHash: hashText(t0), knownTranscriptPath: codexPath, codexSessionsRoot: join(dir, 'codex') }
    );
    assert.equal(codexBatch.anchorMatched, true);
    assert.deepEqual(codexBatch.turns.map((x) => x.reply), [t1, t3]);

    // Claude Code
    const claudeUuid = 'efefefef-3333-4333-8333-333333333333';
    const claudeDir = join(dir, 'claude', '-tmp-repo');
    await mkdir(claudeDir, { recursive: true });
    const claudePath = join(claudeDir, `${claudeUuid}.jsonl`);
    await writeFile(
      claudePath,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-29T02:16:18Z', message: { role: 'user', content: 'peer0' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-29T02:17:33Z', message: { id: 'm0', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: t0 }] } }),
        JSON.stringify({ type: 'user', timestamp: '2026-12-29T02:26:56Z', message: { role: 'user', content: '#2705' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-29T02:27:40Z', message: { id: 'm1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: t1 }] } }),
        JSON.stringify({ type: 'user', timestamp: '2026-12-29T02:28:53Z', message: { role: 'user', content: 'review2' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-29T02:29:32Z', message: { id: 'm3', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: t3 }] } }),
      ].join('\n') + '\n',
      'utf8'
    );
    const claudeBatch = await readNativeTurnsSinceWatermark(
      { cwd: '/tmp/repo', argv: ['claude', '--resume', claudeUuid], status: { app: 'claude-code', state: 'done' } },
      { afterReply: t0, afterReplyHash: hashText(t0), claudeProjectsRoot: join(dir, 'claude'), claudeSessionsRoot: join(dir, 'claude-sessions') }
    );
    assert.equal(claudeBatch.anchorMatched, true);
    assert.deepEqual(claudeBatch.turns.map((x) => x.reply), [t1, t3]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

