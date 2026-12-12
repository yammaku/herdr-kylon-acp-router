import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_STATE_DIR = process.env.HERDR_DATA_DIR
  ? resolve(process.env.HERDR_DATA_DIR, '.state')
  : resolve(__dirname, '../.state');

function sanitizeKey(target) {
  return String(target || 'default').replace(/[^A-Za-z0-9_.-]/g, '_');
}

export function createTurnStateStore(stateDir = DEFAULT_STATE_DIR) {
  function filePathFor(target) {
    return resolve(stateDir, `${sanitizeKey(target)}.json`);
  }

  return {
    async read(target) {
      try {
        const raw = await readFile(filePathFor(target), 'utf8');
        const parsed = JSON.parse(raw);
        return {
          inFlight: parsed.inFlight || null,
          queue: Array.isArray(parsed.queue) ? parsed.queue : [],
        };
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          return { inFlight: null, queue: [] };
        }
        throw err;
      }
    },

    async write(target, state) {
      const fp = filePathFor(target);
      await mkdir(dirname(fp), { recursive: true });
      await writeFile(fp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    },

    async clear(target) {
      try {
        await unlink(filePathFor(target));
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    },
  };
}
