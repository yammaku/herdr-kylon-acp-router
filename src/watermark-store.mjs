import { mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WATERMARK_DIR = process.env.HERDR_DATA_DIR
  ? resolve(process.env.HERDR_DATA_DIR, '.watermarks')
  : resolve(__dirname, '../.watermarks');

function safeKey(target) {
  return String(target || 'default').replace(/[^A-Za-z0-9._-]/g, '_');
}

export function hashText(text) {
  return createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means process exists under another user; ESRCH means dead
    return err?.code === 'EPERM';
  }
}

export function getKnownTranscriptPath(wm, info) {
  if (!wm?.transcriptPath) return '';
  if (
    typeof info?.created_ms === 'number' &&
    typeof wm.transcriptCreatedMs === 'number' &&
    wm.transcriptCreatedMs !== info.created_ms
  ) {
    return '';
  }
  return String(wm.transcriptPath);
}

export function createWatermarkStore(baseDir = DEFAULT_WATERMARK_DIR) {
  function filePath(target) {
    return join(baseDir, `${safeKey(target)}.json`);
  }

  return {
    baseDir,

    async read(target) {
      try {
        const raw = await readFile(filePath(target), 'utf8');
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    },

    async write(target, patch) {
      await mkdir(baseDir, { recursive: true });
      const prev = (await this.read(target)) || {};
      const next = {
        ...prev,
        ...patch,
        target,
        updatedAt: new Date().toISOString(),
      };
      await writeFile(filePath(target), JSON.stringify(next, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
      return next;
    },

    async markLiveTurnStart(target, { pid = process.pid, turn = null, statusMs = null, nowMs = Date.now() } = {}) {
      return this.write(target, {
        inLiveAcpTurn: true,
        acpPid: pid,
        liveStartedAtMs: nowMs,
        ...(typeof turn === 'number' ? { liveStartTurn: turn } : {}),
        ...(typeof statusMs === 'number' ? { liveStartStatusMs: statusMs } : {}),
      });
    },

    async markDelivered(
      target,
      {
        turn = null,
        statusMs = null,
        screenText = '',
        deliveredReply = '',
        transcriptPath = '',
        transcriptCreatedMs = null,
        transcriptMtimeMs = null,
        transcriptSize = null,
        resumeMeta = null,
      } = {}
    ) {
      let resolvedMtimeMs = transcriptMtimeMs;
      let resolvedSize = transcriptSize;
      if (transcriptPath && (resolvedMtimeMs == null || resolvedSize == null)) {
        try {
          const st = await stat(String(transcriptPath));
          if (st.isFile()) {
            if (resolvedMtimeMs == null) resolvedMtimeMs = st.mtimeMs;
            if (resolvedSize == null) resolvedSize = st.size;
          }
        } catch {
          // Ignore missing/mock transcript paths
        }
      }
      return this.write(target, {
        inLiveAcpTurn: false,
        acpPid: null,
        liveStartedAtMs: null,
        ...(typeof turn === 'number' ? { lastDeliveredTurn: turn } : {}),
        ...(typeof statusMs === 'number' ? { lastDeliveredStatusMs: statusMs } : {}),
        ...(transcriptPath
          ? {
              transcriptPath: String(transcriptPath),
              ...(typeof transcriptCreatedMs === 'number' ? { transcriptCreatedMs } : {}),
            }
          : {}),
        ...(typeof resolvedMtimeMs === 'number' && Number.isFinite(resolvedMtimeMs)
          ? { lastDeliveredTranscriptMtimeMs: resolvedMtimeMs }
          : {}),
        ...(typeof resolvedSize === 'number' && Number.isFinite(resolvedSize)
          ? { lastDeliveredTranscriptSize: resolvedSize }
          : {}),
        ...(resumeMeta && typeof resumeMeta === 'object' ? { resumeMeta } : {}),
        lastDeliveredReply: String(deliveredReply || '').slice(-4000),
        lastDeliveredReplyHash: hashText(deliveredReply),
        lastDeliveredScreenTail: String(screenText || '').slice(-2000),
        lastDeliveredScreenHash: hashText(String(screenText || '').slice(-2000)),
      });
    },

    async clearLiveLease(target) {
      return this.write(target, {
        inLiveAcpTurn: false,
        acpPid: null,
        liveStartedAtMs: null,
      });
    },

    async clear(target) {
      await rm(filePath(target), { force: true }).catch(() => {});
    },
  };
}
