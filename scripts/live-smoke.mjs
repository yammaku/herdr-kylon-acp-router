import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const binPath = resolve(__dirname, '../bin/herdr-acp-router.mjs');

const child = spawn(process.execPath, [binPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

child.stderr.on('data', (chunk) => process.stderr.write(chunk));

const rl = createInterface({ input: child.stdout });
const pending = new Map();
const notifications = [];

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && pending.has(msg.id)) {
    const { resolve: res } = pending.get(msg.id);
    pending.delete(msg.id);
    res(msg);
  } else {
    notifications.push(msg);
  }
});

let nextId = 1;
function rpc(method, params) {
  const id = nextId++;
  return new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`Timeout on ${method}`)), 120000);
    pending.set(id, {
      resolve: (val) => {
        clearTimeout(timer);
        res(val);
      },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

const WORKSPACE_ID = process.env.KYLON_WORKSPACE_ID || 'ws_example';
const ROOM_ID = process.env.KYLON_ROOM_ID || 'room_example';
const THREAD_ROOT_ID = process.env.KYLON_THREAD_ROOT_ID || 'thread_example';
const USER_ID = process.env.KYLON_USER_ID || 'user_example';

async function main() {
  const init = await rpc('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'live-smoke-test', version: '0.1.0' },
  });
  console.log('1. initialize OK:', JSON.stringify(init.result.agentInfo), 'protocolVersion=', init.result.protocolVersion);

  const sess = await rpc('session/new', { cwd: process.cwd(), mcpServers: [] });
  const sessionId = sess.result.sessionId;
  console.log('2. session/new OK:', sessionId);

  const n0 = notifications.length;
  const routesResp = await rpc('session/prompt', {
    sessionId,
    prompt: [
      {
        type: 'text',
        text: [
          `[Current Assignment Context]`,
          `- Workspace: ${WORKSPACE_ID}`,
          `- Room: ${ROOM_ID}`,
          `- Thread root: ${THREAD_ROOT_ID}`,
          '- Trigger message: smoke_routes_1',
          '[User Request]',
          `Author: Owner (human, \`${USER_ID}\`)`,
          '!routes',
        ].join('\n'),
      },
    ],
  });
  console.log('3. !routes OK:', routesResp.result.stopReason);
  console.log(notifications.slice(n0).map((n) => n.params?.update?.content?.text).join('\n'));

  const n1 = notifications.length;
  const tStart = Date.now();
  const chiefResp = await rpc('session/prompt', {
    sessionId,
    prompt: [
      {
        type: 'text',
        text: [
          `[Current Assignment Context]`,
          `- Workspace: ${WORKSPACE_ID}`,
          `- Room: ${ROOM_ID}`,
          `- Thread root: ${THREAD_ROOT_ID}`,
          '- Trigger message: smoke_live_chief_1',
          '[User Request]',
          `Author: Owner (human, \`${USER_ID}\`)`,
          'Report the current git status and test count in 2 short lines. Do not modify any files.',
        ].join('\n'),
      },
    ],
  });
  const elapsedMs = Date.now() - tStart;
  console.log(`4. Live pilot-agy round-trip OK (${elapsedMs}ms):`, chiefResp.result.stopReason);
  console.log('--- EXTRACTED CHIEF REPLY ---');
  console.log(notifications.slice(n1).map((n) => n.params?.update?.content?.text).join('\n'));
  console.log('-----------------------------');

  child.stdin.end();
  child.kill('SIGTERM');
}

main().catch((err) => {
  console.error(err);
  child.kill('SIGTERM');
  process.exit(1);
});
