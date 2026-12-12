import { mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WATCH_DIR = process.env.HERDR_DATA_DIR
  ? resolve(process.env.HERDR_DATA_DIR, '.watches')
  : resolve(__dirname, '../.watches');

function safeKey(target) {
  return String(target || 'default').replace(/[^A-Za-z0-9._-]/g, '_');
}

export function createWatchStore(baseDir = DEFAULT_WATCH_DIR) {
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

    async write(target, ticket) {
      await mkdir(baseDir, { recursive: true });
      const payload = {
        ...ticket,
        target,
        updatedAt: new Date().toISOString(),
      };
      await writeFile(filePath(target), JSON.stringify(payload, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
      return payload;
    },

    async clear(target) {
      await rm(filePath(target), { force: true }).catch(() => {});
    },

    async list() {
      try {
        const files = await readdir(baseDir);
        const tickets = [];
        for (const f of files) {
          if (!f.endsWith('.json')) continue;
          try {
            const raw = await readFile(join(baseDir, f), 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed?.target) tickets.push(parsed);
          } catch {
            // Skip malformed ticket
          }
        }
        return tickets;
      } catch {
        return [];
      }
    },
  };
}
