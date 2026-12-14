import { ctx, state } from '@kylon/workflow-sdk';

const DEFAULT_OWNER_USER_ID = process.env.KYLON_OWNER_USER_ID || '';
const MAX_SEEN_IDS = 200;

if (ctx.trigger.kind !== 'webhook') {
  console.error(`Ignoring non-webhook trigger kind=${ctx.trigger.kind}`);
  process.exit(0);
}

const rawPayload = ctx.trigger.bodyTruncated
  ? await ctx.trigger.body.json()
  : ctx.trigger.bodyJson;

if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
  console.error('Invalid webhook payload: expected JSON object');
  process.exit(1);
}

const payload = rawPayload as Record<string, unknown>;
const eventId = typeof payload.eventId === 'string' ? payload.eventId.trim() : '';
const source = typeof payload.source === 'string' ? payload.source.trim().slice(0, 64) : '';
const body = typeof payload.body === 'string' ? payload.body.trim().slice(0, 12000) : '';
const title = typeof payload.title === 'string' ? payload.title.trim().slice(0, 120) : '';
const urgent = payload.urgent === true;
const notifyUserId =
  typeof payload.mentionUserId === 'string' && payload.mentionUserId.trim()
    ? payload.mentionUserId.trim()
    : DEFAULT_OWNER_USER_ID;
const threadRootId =
  typeof payload.threadRootId === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(payload.threadRootId.trim())
    ? payload.threadRootId.trim()
    : '';

if (!eventId || eventId.length > 128) {
  console.error('Rejected payload: missing or invalid eventId');
  process.exit(1);
}
if (!source || !body) {
  console.error(`Rejected payload eventId=${eventId}: missing source or body`);
  process.exit(1);
}

const apiBase = (process.env.P2_API_BASE || '').replace(/\/+$/, '');
const apiToken = process.env.KYLON_API_TOKEN || '';
if (!apiBase || !apiToken) {
  console.error(`Missing runtime workspace API config for eventId=${eventId}`);
  process.exit(1);
}

const prev = await state.get({ view: 'latest' });
const prevSeen: string[] = Array.isArray((prev?.state as Record<string, unknown> | undefined)?.seenEventIds)
  ? ((prev.state as Record<string, unknown>).seenEventIds as string[])
  : [];

if (prevSeen.includes(eventId)) {
  console.log(`Duplicate eventId=${eventId} suppressed`);
  process.exit(0);
}

const headerParts = [`[${source}]`];
if (title) headerParts.push(title);
const prefix = urgent && notifyUserId ? `@${notifyUserId} ` : '';
const messageText = `${prefix}${headerParts.join(' · ')}\n${body}`;

if (threadRootId) {
  // Post directly inside the session's dedicated Thread (no main-timeline clutter, no agent loop)
  const resp = await fetch(`${apiBase}/workspaces/${ctx.workspaceId}/rooms/${ctx.roomId}/agent/threads`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      target_type: 'message',
      target_id: threadRootId,
      text: messageText,
      mentions: urgent && notifyUserId ? [notifyUserId] : [],
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    console.error(`Thread delivery failed eventId=${eventId} status=${resp.status} body=${errText.slice(0, 300)}`);
    process.exit(1);
  }
} else {
  // Room-level notice when no session threadRootId is specified (UI endpoint does not activate room main agent)
  const resp = await fetch(`${apiBase}/workspaces/${ctx.workspaceId}/rooms/${ctx.roomId}/messages/ui`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      fallback_text: messageText,
      blocks: [{ type: 'markdown', content: messageText }],
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    console.error(`Room notice delivery failed eventId=${eventId} status=${resp.status} body=${errText.slice(0, 300)}`);
    process.exit(1);
  }
}

const nextSeen = [...prevSeen, eventId].slice(-MAX_SEEN_IDS);
const saved = await state.set(
  { seenEventIds: nextSeen, lastEventId: eventId, lastSource: source, lastThreadRootId: threadRootId || null, updatedAt: ctx.now() },
  { schemaVersion: '2', validationStatus: 'passed' }
);
if (!saved?.saved) {
  console.error(`Delivered eventId=${eventId} but failed to persist idempotency state`);
  process.exit(1);
}

console.log(`Published notification eventId=${eventId} source=${source} thread=${threadRootId || 'room'} urgent=${urgent}`);
