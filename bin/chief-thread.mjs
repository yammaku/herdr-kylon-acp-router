#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { loadConfig, resolveProjectByCwd, listRoomThreadRoutes } from '../src/config.mjs';
import { createHcClient } from '../src/hc-client.mjs';

const DEFAULT_WEBHOOKS_PATH = resolve(homedir(), '.config/herdr-acp-router/webhooks.json');

export function parseChiefThreadArgs(argv) {
  const opts = {
    subcommand: null,
    target: null,
    fromTarget: '',
    title: '',
    note: '',
    room: '',
    eventId: '',
    dryRun: false,
    help: false,
    webhooksPath: process.env.HERDR_WEBHOOKS_CONFIG || DEFAULT_WEBHOOKS_PATH,
    routesPath: process.env.HERDR_ACP_CONFIG,
  };

  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') {
      opts.dryRun = true;
    } else if ((a === '--from' || a === '-f') && argv[i + 1]) {
      opts.fromTarget = argv[++i];
    } else if ((a === '--title' || a === '-t') && argv[i + 1]) {
      opts.title = argv[++i];
    } else if ((a === '--note' || a === '-n' || a === '--summary') && argv[i + 1]) {
      opts.note = argv[++i];
    } else if ((a === '--room' || a === '-r') && argv[i + 1]) {
      opts.room = argv[++i];
    } else if (a === '--event-id' && argv[i + 1]) {
      opts.eventId = argv[++i];
    } else if (a === '--webhooks' && argv[i + 1]) {
      opts.webhooksPath = argv[++i];
    } else if (a === '--routes' && argv[i + 1]) {
      opts.routesPath = argv[++i];
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else {
      positional.push(a);
    }
  }

  opts.subcommand = positional[0] || null;
  opts.target = positional[1] || null;
  return opts;
}

function usageText() {
  return [
    'Usage:',
    '  chief-thread open <target> [--from <oldChief>] [--title "<title>"] [--note "<summary>"] [--room <room>] [--dry-run]',
    '  chief-thread list [--room <room>]',
    '',
    'Opens a dedicated Kylon Thread for a live local herdr-core session and binds it automatically.',
    'When --room is omitted, the target project Room is inferred from the session cwd in routes.json.',
  ].join('\n');
}

export async function runChiefThread(
  argv,
  { fetchImpl = fetch, hcClientFactory = createHcClient, nonceGenerator = () => randomBytes(12).toString('hex') } = {}
) {
  const opts = parseChiefThreadArgs(argv);
  if (opts.help || !opts.subcommand || (opts.subcommand !== 'open' && opts.subcommand !== 'list')) {
    return { ok: Boolean(opts.help), output: usageText() };
  }

  const config = await loadConfig(opts.routesPath);

  if (opts.subcommand === 'list') {
    const filter = opts.room ? { roomId: opts.room, roomName: opts.room } : {};
    const routes = opts.room
      ? listRoomThreadRoutes(config, filter)
      : (config.routes || []).filter((r) => Boolean(r.match?.threadRootId));

    if (routes.length === 0) {
      return { ok: true, output: 'No session threads bound in routes.json.' };
    }
    const lines = routes.map((r) => {
      const ho = r.handedOverTo ? ` [handedOver -> ${r.handedOverTo.target}:${r.handedOverTo.threadRootId}]` : '';
      return `${r.match.roomName || r.match.roomId} | ${r.target} | thread=${r.match.threadRootId} | ${r.title || r.target}${ho}`;
    });
    return { ok: true, output: lines.join('\n') };
  }

  // subcommand === 'open'
  if (!opts.target) {
    return { ok: false, output: usageText() };
  }

  const hc = hcClientFactory(config.hcBin);
  const info = await hc.get(opts.target);
  if (info?.state !== 'live') {
    throw new Error(`herdr-core session "${opts.target}" is not live (state=${info?.state || 'unknown'})`);
  }

  // Resolve target room: explicit --room > cwd match in config.projects
  let roomKey = opts.room;
  let roomId = '';
  if (!roomKey && info.cwd) {
    const proj = resolveProjectByCwd(config, info.cwd);
    if (proj) {
      roomKey = proj.roomName || proj.roomId;
      roomId = proj.roomId || '';
    }
  }
  if (!roomKey) {
    throw new Error(
      `Could not infer project room for "${opts.target}" (cwd=${info.cwd || 'unknown'}). Pass --room <roomName>.`
    );
  }

  const webhooksRaw = await readFile(opts.webhooksPath, 'utf8');
  const webhooksMap = JSON.parse(webhooksRaw);
  let entry = webhooksMap[roomKey];
  if (!entry) {
    for (const [k, v] of Object.entries(webhooksMap)) {
      if (v?.roomId === roomKey || (roomId && v?.roomId === roomId)) {
        roomKey = k;
        entry = v;
        break;
      }
    }
  }
  if (!entry?.spawnUrl) {
    throw new Error(`No spawnUrl configured for room "${roomKey}" in ${opts.webhooksPath}`);
  }

  const bindNonce = nonceGenerator();
  const title = opts.title || (opts.fromTarget ? `${opts.target} — 接棒 ${opts.fromTarget}` : opts.target);
  const payload = {
    eventId: opts.eventId || `spawn_${Date.now()}_${randomUUID().slice(0, 8)}`,
    target: opts.target,
    bindNonce,
    title,
    agent: info.status?.app || info.foreground?.name || '',
    cwd: info.cwd || '',
  };
  if (opts.fromTarget) payload.fromTarget = opts.fromTarget;
  if (opts.note) payload.note = opts.note;

  if (opts.dryRun) {
    return {
      ok: true,
      output: JSON.stringify({ dryRun: true, room: roomKey, payload: { ...payload, bindNonce: '<redacted>' } }, null, 2),
      payload,
    };
  }

  // Write cryptographic one-time bind nonce to local hc session before firing the webhook
  await hc.setLabels(opts.target, { kylon_bind: bindNonce });

  const resp = await fetchImpl(entry.spawnUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const respText = await resp.text();
  if (!resp.ok) {
    // Roll back unused nonce on webhook delivery failure
    await hc.setLabels(opts.target, { kylon_bind: '' }).catch(() => {});
    throw new Error(`Session spawner webhook POST failed (${resp.status}): ${respText.slice(0, 200)}`);
  }

  return {
    ok: true,
    output: `Triggered new Kylon Thread for "${opts.target}" in ${roomKey} (eventId=${payload.eventId}${opts.fromTarget ? `, from=${opts.fromTarget}` : ''})`,
    payload,
  };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('chief-thread')) {
  runChiefThread(process.argv.slice(2))
    .then((res) => {
      console.log(res.output);
      if (!res.ok) process.exit(1);
    })
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
