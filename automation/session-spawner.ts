import { ctx, state, sendMessage } from '@kylon/workflow-sdk';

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
const target = typeof payload.target === 'string' ? payload.target.trim() : '';
const bindNonce = typeof payload.bindNonce === 'string' ? payload.bindNonce.trim().toLowerCase() : '';
const fromTarget = typeof payload.fromTarget === 'string' ? payload.fromTarget.trim() : '';
const title = typeof payload.title === 'string' ? payload.title.trim().slice(0, 120) : '';
const note = typeof payload.note === 'string' ? payload.note.trim().slice(0, 1500) : '';
const agent = typeof payload.agent === 'string' ? payload.agent.trim().slice(0, 64) : '';
const cwd = typeof payload.cwd === 'string' ? payload.cwd.trim().slice(0, 260) : '';

if (!eventId || eventId.length > 128) {
  console.error('Rejected payload: missing or invalid eventId');
  process.exit(1);
}
if (!/^[A-Za-z0-9._-]{1,64}$/.test(target)) {
  console.error(`Rejected payload eventId=${eventId}: invalid target`);
  process.exit(1);
}
if (!/^[a-f0-9]{16,64}$/.test(bindNonce)) {
  console.error(`Rejected payload eventId=${eventId}: invalid bindNonce`);
  process.exit(1);
}
if (fromTarget && !/^[A-Za-z0-9._-]{1,64}$/.test(fromTarget)) {
  console.error(`Rejected payload eventId=${eventId}: invalid fromTarget`);
  process.exit(1);
}

const prev = await state.get({ view: 'latest' });
const prevSeen: string[] = Array.isArray((prev?.state as Record<string, unknown> | undefined)?.seenEventIds)
  ? ((prev.state as Record<string, unknown>).seenEventIds as string[])
  : [];

if (prevSeen.includes(eventId)) {
  console.log(`Duplicate spawn eventId=${eventId} suppressed`);
  process.exit(0);
}

const nextSeen = [...prevSeen, eventId].slice(-MAX_SEEN_IDS);
const saved = await state.set(
  { seenEventIds: nextSeen, lastEventId: eventId, lastTarget: target, updatedAt: ctx.now() },
  { schemaVersion: '1', validationStatus: 'passed' }
);
if (!saved?.saved) {
  console.error(`Failed to persist spawn idempotency state for eventId=${eventId}`);
  process.exit(1);
}

const displayTitle = title || (fromTarget ? `${target} — 接棒 ${fromTarget}` : target);
const meta = [agent, cwd].filter(Boolean).join(' · ');
const lines = [
  `新会话 \`${target}\` 已上线${fromTarget ? `（接棒 \`${fromTarget}\`）` : ''}${meta ? ` · ${meta}` : ''}`,
];
if (note) {
  lines.push(note);
}
lines.push(`[title:${displayTitle}]`);
lines.push(fromTarget ? `[bind:${target}:${bindNonce}:from=${fromTarget}]` : `[bind:${target}:${bindNonce}]`);

await sendMessage(lines.join('\n'));
console.log(`Spawned session thread root eventId=${eventId} target=${target} from=${fromTarget || 'none'}`);
