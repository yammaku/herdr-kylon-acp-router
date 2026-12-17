import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import {
  inspectLocalFileLinks,
  downgradeLocalFileLinks,
  rewriteLocalFileLinks,
  isSensitiveFileLinkPath,
} from '../src/local-file-links.mjs';
import { createAsyncDeliveryStore, tryHandleVerifiedAsyncDelivery } from '../src/async-delivery.mjs';
import { createWatchStore } from '../src/watch-store.mjs';
import { processWatchTicket } from '../bin/herdr-watchd.mjs';
import { createAcpServer } from '../src/acp-server.mjs';

test('rewriteLocalFileLinks uploads readable docs once, preserves code blocks, downgrades source & sensitive links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-file-links-'));
  try {
    const summaryPath = join(dir, 'SUMMARY.md');
    const agentsPath = join(dir, 'AGENTS.md');
    const cjkPath = join(dir, '汇报 最终版.md');
    const shotPath = join(dir, 'frame(1).png');
    const codePath = join(dir, 'cards.ts');
    const bigPath = join(dir, 'huge.pdf');
    await writeFile(summaryPath, '# Slice 8 Summary\n', 'utf8');
    await writeFile(agentsPath, '# Agents\n', 'utf8');
    await writeFile(cjkPath, '# 中文\n', 'utf8');
    await writeFile(shotPath, 'PNG', 'utf8');
    await writeFile(codePath, 'export const x = 1;\n', 'utf8');
    await writeFile(bigPath, 'PDF', 'utf8');

    const summaryUrl = pathToFileURL(summaryPath).href;
    const agentsUrl = `${pathToFileURL(agentsPath).href}#L16`;
    const cjkUrl = pathToFileURL(cjkPath).href;
    const shotUrl = pathToFileURL(shotPath).href;
    const codeUrl = `${pathToFileURL(codePath).href}#L295-L320`;
    const missingUrl = pathToFileURL(join(dir, 'missing.md')).href;
    const bigUrl = pathToFileURL(bigPath).href;

    const input = [
      `完整审阅页：[SUMMARY.md](${summaryUrl})，再提一次：[SUMMARY.md](${summaryUrl})。`,
      `规则：[AGENTS.md](${agentsUrl})，中文：[汇报](${cjkUrl})，截图：![截图](${shotUrl})。`,
      `源码：[\`cards.ts\`](${codeUrl})、缺失：[missing.md](${missingUrl})、超大：[huge.pdf](${bigUrl})。`,
      `敏感：[secret](file:///Users/demo/.ssh/notes.md) 与 [.env](file:///tmp/.env)。`,
      '行内代码保留：`[SUMMARY.md](file:///tmp/in-code.md)`。',
      '```markdown',
      `[SUMMARY.md](${summaryUrl})`,
      '```',
    ].join('\n');

    const inspected = inspectLocalFileLinks(input);
    assert.equal(inspected.totalCount, 10);
    assert.equal(inspected.uploadableCount, 6); // SUMMARY, AGENTS, cjk, shot, missing, big (not code, not .ssh, not .env)

    const uploadedBatches = [];
    const res = await rewriteLocalFileLinks({
      text: input,
      ctx: { workspaceId: 'ws_1', roomId: 'room_1' },
      maxBytes: 100,
      statFn: async (p) => {
        if (p === bigPath) return { isFile: () => true, size: 500 };
        if (p.endsWith('missing.md')) throw new Error('ENOENT');
        return { isFile: () => true, size: 12 };
      },
      uploadFilesFn: async ({ paths }) => {
        uploadedBatches.push(paths);
        const uploadedIds = [];
        const uploadedByPath = {};
        paths.forEach((p, idx) => {
          const id = `f_${idx + 1}`;
          uploadedIds.push(id);
          uploadedByPath[p] = id;
        });
        return { uploadedIds, uploadedByPath, warnings: [] };
      },
    });

    // Only the 4 valid readable files uploaded once each
    assert.equal(uploadedBatches.length, 1);
    assert.deepEqual(uploadedBatches[0], [summaryPath, agentsPath, cjkPath, shotPath]);
    assert.equal(res.uploadedIds.length, 4);
    assert.equal(res.rewrittenCount, 5); // SUMMARY x2 + AGENTS + cjk + shot
    assert.equal(res.downgradedCount, 5); // cards.ts + missing.md + huge.pdf + .ssh/notes.md + .env

    // Verify rewritten output
    assert.match(res.text, /\[SUMMARY\.md\]\(\/preview\/workspaces\/ws_1\/files\/f_1\?room=room_1\)，再提一次：\[SUMMARY\.md\]\(\/preview\/workspaces\/ws_1\/files\/f_1\?room=room_1\)/);
    assert.match(res.text, /\[AGENTS\.md\]\(\/preview\/workspaces\/ws_1\/files\/f_2\?room=room_1\) \(L16\)/);
    assert.match(res.text, /\[汇报\]\(\/preview\/workspaces\/ws_1\/files\/f_3\?room=room_1\)/);
    assert.match(res.text, /截图：\[截图\]\(\/preview\/workspaces\/ws_1\/files\/f_4\?room=room_1\)/);
    assert.ok(!res.text.includes('!['), 'image bang should not remain on Kylon preview link');
    assert.match(res.text, /源码：`cards\.ts#L295-L320`/);
    assert.match(res.text, /缺失：`missing\.md`/);
    assert.match(res.text, /超大：`huge\.pdf`/);
    assert.match(res.text, /敏感：`secret` 与 `\.env`/);

    // Inline code and fenced code blocks stayed untouched
    assert.ok(res.text.includes('行内代码保留：`[SUMMARY.md](file:///tmp/in-code.md)`。'));
    assert.ok(res.text.includes(`\`\`\`markdown\n[SUMMARY.md](${summaryUrl})\n\`\`\``));

    // Sensitive path guard checks
    assert.equal(isSensitiveFileLinkPath('/Users/x/.ssh/readme.md'), true);
    assert.equal(isSensitiveFileLinkPath('/Users/x/.kylon/session.md'), true);
    assert.equal(isSensitiveFileLinkPath('/Users/x/.kylon/agents/abc123/workdir/repo/README.md'), false);
    assert.equal(isSensitiveFileLinkPath('/Users/x/.config/herdr-acp-router/webhooks.json'), true);
    assert.equal(isSensitiveFileLinkPath('/Users/x/.gemini/antigravity-cli/brain/abc/scratch/SUMMARY.md'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rewriteLocalFileLinks reuses preUploadedByPath, caps maxUploads, and falls back gracefully on upload error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-file-links-cap-'));
  try {
    const files = [];
    for (let i = 1; i <= 4; i++) {
      const p = join(dir, `doc${i}.md`);
      await writeFile(p, `# Doc ${i}\n`, 'utf8');
      files.push(p);
    }

    const text = files.map((p, i) => `[doc${i + 1}.md](${pathToFileURL(p).href})`).join(' ');
    const uploadedPaths = [];
    const res = await rewriteLocalFileLinks({
      text,
      ctx: { workspaceId: 'ws_2', roomId: 'room_2' },
      preUploadedByPath: { [files[0]]: 'pre_f1' },
      maxUploads: 2,
      uploadFilesFn: async ({ paths }) => {
        uploadedPaths.push(...paths);
        return {
          uploadedIds: ['new_f2', 'new_f3'],
          uploadedByPath: { [paths[0]]: 'new_f2', [paths[1]]: 'new_f3' },
          warnings: [],
        };
      },
    });

    // doc1 reused preUploadedByPath; doc2 & doc3 uploaded (cap=2); doc4 downgraded
    assert.deepEqual(uploadedPaths, [files[1], files[2]]);
    assert.ok(res.text.includes('[doc1.md](/preview/workspaces/ws_2/files/pre_f1?room=room_2)'));
    assert.ok(res.text.includes('[doc2.md](/preview/workspaces/ws_2/files/new_f2?room=room_2)'));
    assert.ok(res.text.includes('[doc3.md](/preview/workspaces/ws_2/files/new_f3?room=room_2)'));
    assert.ok(res.text.includes('`doc4.md`'));

    // Graceful fallback when uploadFilesFn throws
    const failedRes = await rewriteLocalFileLinks({
      text: `看 [doc1.md](${pathToFileURL(files[0]).href})`,
      ctx: { workspaceId: 'ws_2', roomId: 'room_2' },
      uploadFilesFn: async () => {
        throw new Error('network error');
      },
    });
    assert.equal(failedRes.text, '看 `doc1.md`');
    assert.equal(failedRes.downgradedCount, 1);

    // Synchronous downgrader helper strips all non-code file:// links
    assert.equal(
      downgradeLocalFileLinks(`见 [doc1.md](${pathToFileURL(files[0]).href}#L5) 和 \`[keep](file:///x)\``),
      '见 `doc1.md#L5` 和 `[keep](file:///x)`'
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('tryHandleVerifiedAsyncDelivery rewrites file:// links before posting thread msg', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-async-file-links-'));
  try {
    const mdPath = join(dir, 'REPORT.md');
    await writeFile(mdPath, '# Report\n', 'utf8');
    const store = createAsyncDeliveryStore(join(dir, 'deliveries'));

    const { eventId, nonce } = await store.stage({
      target: 'usecase-cheif',
      roomId: 'room_loaf',
      threadRootId: 'root_123',
      title: '后台完成',
      text: `审阅页：[REPORT.md](${pathToFileURL(mdPath).href})，代码：[cards.ts](file:///repo/cards.ts#L42)`,
      urgent: false,
    });

    const postedCmds = [];
    const res = await tryHandleVerifiedAsyncDelivery({
      rawPromptText: `[herdr-async-deliver] {"eventId":"${eventId}","nonce":"${nonce}"}`,
      parsed: { workspaceId: 'ws_main', roomId: 'room_loaf', threadRootId: 'root_123' },
      config: { kylonBin: 'mock-kylon', allowedUserIds: ['user_ray'] },
      asyncDeliveryStore: store,
      uploadFilesFn: async ({ paths }) => {
        const uploadedByPath = {};
        const uploadedIds = paths.map((p, i) => {
          const id = `file_up_${i + 1}`;
          uploadedByPath[p] = id;
          return id;
        });
        return { uploadedIds, uploadedByPath, warnings: [] };
      },
      exec: async (_bin, args) => {
        postedCmds.push(args);
        return '{"ok":true}';
      },
    });

    assert.equal(res.handled, true);
    assert.equal(res.status, 'delivered');
    assert.equal(postedCmds.length, 1);
    const textIdx = postedCmds[0].indexOf('--text');
    const postedText = postedCmds[0][textIdx + 1];
    assert.ok(postedText.includes('[REPORT.md](/preview/workspaces/ws_main/files/file_up_1?room=room_loaf)'));
    assert.ok(postedText.includes('`cards.ts#L42`'));
    assert.ok(!postedText.includes('file://'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('herdr-watchd routes uploadable file:// links via richDeliverer and downgrades plain-webhook fallback', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-watchd-file-links-'));
  try {
    const mdPath = join(dir, 'SUMMARY.md');
    await writeFile(mdPath, '# Summary\n', 'utf8');
    const mdUrl = pathToFileURL(mdPath).href;

    const richCalls = [];
    const plainCalls = [];
    const mockHc = {
      async get() {
        return { state: 'live', turn: 2, status: { state: 'done', msg: '' } };
      },
      async read() {
        return {
          text: `> check summary\n  审阅页：[SUMMARY.md](${mdUrl})，代码：[cards.ts](file:///repo/cards.ts#L8)\n`,
        };
      },
    };

    const watchStore = createWatchStore(join(dir, 'watches-1'));
    const ticket1 = await watchStore.write('chief_x', {
      roomId: 'room_x',
      threadRootId: 'thread_x',
      beforeText: '',
      sentText: 'check summary',
      expectedTurn: 2,
      lastDeliveredText: '',
    });

    // 1) When richDeliverer is available, uploadable file:// link triggers richDeliverer with original coreText
    await processWatchTicket(ticket1, {
      watchStore,
      stabilityMap: new Map(),
      hcClientFactory: () => mockHc,
      richDeliverer: async (payload) => {
        richCalls.push(payload);
        return { delivered: true, eventId: 'evt_rich_1' };
      },
      notifyRunner: async (args) => {
        plainCalls.push(args);
      },
      logger: () => {},
    });

    assert.equal(richCalls.length, 1);
    assert.equal(plainCalls.length, 0);
    assert.ok(richCalls[0].text.includes(`file://`), 'richDeliverer should receive raw file:// for upload+rewrite');

    // 2) When richDeliverer fails, plain-webhook fallback downgrades file:// links cleanly
    const watchStore2 = createWatchStore(join(dir, 'watches-2'));
    const ticket2 = await watchStore2.write('chief_y', {
      roomId: 'room_y',
      threadRootId: 'thread_y',
      beforeText: '',
      sentText: 'check summary',
      expectedTurn: 2,
      lastDeliveredText: '',
    });
    await processWatchTicket(ticket2, {
      watchStore: watchStore2,
      stabilityMap: new Map(),
      hcClientFactory: () => mockHc,
      richDeliverer: async () => ({ delivered: false, reason: 'no_rich_url' }),
      notifyRunner: async (args) => {
        plainCalls.push(args);
      },
      logger: () => {},
    });

    assert.equal(plainCalls.length, 1);
    assert.ok(!plainCalls[0][1].includes('file://'), 'plain fallback must never emit raw file:// links');
    assert.ok(plainCalls[0][1].includes('`SUMMARY.md`'));
    assert.ok(plainCalls[0][1].includes('`cards.ts#L8`'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ACP server live reply rewrites local file:// links to Kylon preview links and downgrades code links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-acp-file-links-'));
  try {
    const mdPath = join(dir, 'SUMMARY.md');
    await writeFile(mdPath, '# Live Summary\n', 'utf8');
    const cfgPath = join(dir, 'routes.json');
    await writeFile(
      cfgPath,
      JSON.stringify({
        hcBin: 'mock-hc',
        kylonBin: 'mock-kylon',
        defaultMode: 'reply',
        tagReplies: true,
        statusReactions: false,
        allowedUserIds: ['user_ray'],
        routes: [
          {
            id: 'r1',
            match: { roomId: 'room_live', threadRootId: 'thread_live' },
            target: 'pilot-agy',
            mode: 'reply',
          },
        ],
      }),
      'utf8'
    );

    const input = new PassThrough();
    const output = new PassThrough();
    const responses = [];
    output.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
        responses.push(JSON.parse(line));
      }
    });

    let sent = false;
    const mockHc = {
      async get() {
        return { state: 'live', turn: sent ? 2 : 1, status: { state: 'idle', msg: '' } };
      },
      async read() {
        if (!sent) return { text: '' };
        return {
          text: `> show report\n  结果见 [SUMMARY.md](${pathToFileURL(mdPath).href}) 与 [cards.ts](file:///repo/cards.ts#L9)。\n`,
        };
      },
      async send() {
        sent = true;
        return { turn: 2, wait: { state: 'idle' } };
      },
    };

    const server = createAcpServer({
      input,
      output,
      logger: () => {},
      configPath: cfgPath,
      hcClientFactory: () => mockHc,
      feedbackFactory: () => ({
        async markWorking() {},
        async markDone() {},
        startActiveQueueWatcher() {
          return { stop() {} };
        },
      }),
      localFileUploader: async ({ paths }) => {
        const uploadedByPath = {};
        const uploadedIds = paths.map((p, i) => {
          const id = `live_f_${i + 1}`;
          uploadedByPath[p] = id;
          return id;
        });
        return { uploadedIds, uploadedByPath, warnings: [] };
      },
    });
    server.start();

    const sendReq = (obj) => input.write(JSON.stringify(obj) + '\n');
    sendReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    sendReq({ jsonrpc: '2.0', id: 2, method: 'session/new', params: {} });

    await new Promise((r) => setTimeout(r, 40));
    const sessRes = responses.find((r) => r.id === 2);
    const sessionId = sessRes.result.sessionId;

    const promptText = [
      '[Current Assignment Context]',
      '- Workspace: ws_live',
      '- Room: room_live',
      '- Trigger message: trig_live_1',
      '- Thread root: thread_live',
      '',
      '[User Request]',
      'Author: Ray (human, `user_ray`)',
      'show report',
    ].join('\n');

    sendReq({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: promptText }] },
    });

    for (let i = 0; i < 40; i++) {
      if (responses.some((r) => r.id === 3)) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    const msgNote = responses.find((r) => r.method === 'session/update' && r.params?.update?.content?.text);
    assert.ok(msgNote, 'expected agent message');
    const outText = msgNote.params.update.content.text;
    assert.ok(
      outText.includes('[SUMMARY.md](/preview/workspaces/ws_live/files/live_f_1?room=room_live)'),
      `Unexpected outText: ${outText}`
    );
    assert.ok(outText.includes('`cards.ts#L9`'), `Unexpected outText: ${outText}`);
    assert.ok(!outText.includes('file://'), `Unexpected file:// in outText: ${outText}`);

    input.end();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
