#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { loadConfig, findRouteForTarget } from '../src/config.mjs';
import { createWatermarkStore } from '../src/watermark-store.mjs';

export const DEFAULT_WEBHOOKS_PATH = resolve(homedir(), '.config/herdr-acp-router/webhooks.json');

export function parseArgs(argv) {
  const opts = {
    targetRoom: null,
    body: null,
    title: '',
    source: process.env.CHIEF_NAME || process.env.HC_TERMINAL_NAME || '',
    urgent: false,
    threadRootId: '',
    eventId: '',
    dryRun: false,
    internalWatchd: false,
    webhooksPath: process.env.HERDR_WEBHOOKS_CONFIG || DEFAULT_WEBHOOKS_PATH,
    routesPath: process.env.HERDR_ACP_CONFIG,
  };

  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--urgent' || a === '-u') {
      opts.urgent = true;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--internal-watchd') {
      opts.internalWatchd = true;
    } else if ((a === '--title' || a === '-t') && argv[i + 1]) {
      opts.title = argv[++i];
    } else if ((a === '--source' || a === '-s') && argv[i + 1]) {
      opts.source = argv[++i];
    } else if (a === '--thread' && argv[i + 1]) {
      opts.threadRootId = argv[++i];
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

  if (positional.length >= 2) {
    opts.targetRoom = positional[0];
    opts.body = positional.slice(1).join(' ');
  }

  return opts;
}

export async function resolveWebhookEntry(targetName, { webhooksPath, routesPath }) {
  const raw = await readFile(webhooksPath, 'utf8');
  const map = JSON.parse(raw);

  // Direct room name or roomId match
  if (map[targetName]) {
    return { roomKey: targetName, entry: map[targetName], inferredThreadRootId: '', inferredSource: '' };
  }
  for (const [k, v] of Object.entries(map)) {
    if (v?.roomId === targetName) {
      return { roomKey: k, entry: v, inferredThreadRootId: '', inferredSource: '' };
    }
  }

  // Also allow passing a Chief name (e.g. `chief3` or `chief4`): look up its active Thread route in routes.json!
  try {
    const routesCfg = await loadConfig(routesPath);
    const route = findRouteForTarget(routesCfg, { target: targetName });
    if (route?.match?.roomId) {
      for (const [k, v] of Object.entries(map)) {
        if (v?.roomId === route.match.roomId || k === route.match.roomName) {
          return {
            roomKey: k,
            entry: v,
            inferredThreadRootId: route.match.threadRootId || '',
            inferredSource: targetName,
          };
        }
      }
    }
  } catch {
    // Ignore routes lookup errors if routes.json isn't present
  }

  throw new Error(`No webhook configured for "${targetName}" in ${webhooksPath}`);
}

export async function runChiefNotify(argv, { fetchImpl = fetch } = {}) {
  const opts = parseArgs(argv);
  if (opts.help || !opts.targetRoom || !opts.body) {
    return {
      ok: Boolean(opts.help),
      output: [
        'Usage: chief-notify <room-or-chief> "<message>" [options]',
        '',
        'Options:',
        '  --source, -s <name>   Sender Chief label (e.g. chief3, chief4)',
        '  --title, -t <title>   Optional short heading',
        '  --urgent, -u          Mention the room owner for immediate mobile push',
        '  --thread <root_id>    Optional Thread root ID to link in the notification',
        '  --event-id <id>       Custom idempotency event ID (auto-generated if omitted)',
        '  --dry-run             Print payload without sending HTTP request',
      ].join('\n'),
    };
  }

  const resolved = await resolveWebhookEntry(opts.targetRoom, {
    webhooksPath: opts.webhooksPath,
    routesPath: opts.routesPath,
  });

  const payload = {
    eventId: opts.eventId || `chief_${Date.now()}_${randomUUID().slice(0, 8)}`,
    source: opts.source || resolved.inferredSource || 'chief',
    body: opts.body,
    urgent: opts.urgent,
  };
  if (opts.title) payload.title = opts.title;
  const threadRootId = opts.threadRootId || resolved.inferredThreadRootId;
  if (threadRootId) payload.threadRootId = threadRootId;

  if (opts.dryRun) {
    return {
      ok: true,
      output: JSON.stringify({ dryRun: true, room: resolved.roomKey, payload }, null, 2),
      payload,
    };
  }

  const resp = await fetchImpl(resolved.entry.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const respText = await resp.text();
  if (!resp.ok) {
    throw new Error(`Webhook POST failed (${resp.status}): ${respText.slice(0, 200)}`);
  }

  // Record manual Chief notification in watermark so herdr-watchd won't double-notify the same turn
  if (!opts.internalWatchd && opts.webhooksPath === DEFAULT_WEBHOOKS_PATH && payload.source && payload.source !== 'chief') {
    try {
      const wmStore = createWatermarkStore();
      await wmStore.write(payload.source, { lastManualNotifyAtMs: Date.now() });
    } catch {
      // Best-effort dedupe marker
    }
  }

  return {
    ok: true,
    output: `Sent notification to ${resolved.roomKey} (eventId=${payload.eventId}, urgent=${payload.urgent})`,
    payload,
  };
}

// Run when invoked directly as CLI
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('chief-notify')) {
  runChiefNotify(process.argv.slice(2))
    .then((res) => {
      console.log(res.output);
      if (!res.ok) process.exit(1);
    })
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
