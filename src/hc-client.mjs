import { execFile } from 'node:child_process';

function runExec(bin, args, { signal, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      args,
      { maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          const wrapped = new Error(
            (stderr || stdout || err.message || `${bin} ${args.join(' ')} failed`).trim()
          );
          wrapped.code = err.code;
          wrapped.killed = err.killed;
          wrapped.stdout = stdout;
          wrapped.stderr = stderr;
          reject(wrapped);
          return;
        }
        resolve({ stdout, stderr });
      }
    );

    if (signal) {
      const onAbort = () => {
        child.kill('SIGTERM');
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
        child.once('exit', () => signal.removeEventListener('abort', onAbort));
      }
    }
  });
}

export function createHcClient(hcBin = 'hc') {
  return {
    async listTable() {
      const { stdout } = await runExec(hcBin, ['ls', '--table'], { timeoutMs: 15000 });
      return stdout.trim();
    },

    async list() {
      const { stdout } = await runExec(hcBin, ['ls', '--json'], { timeoutMs: 15000 });
      const parsed = JSON.parse(stdout);
      return Array.isArray(parsed?.terminals) ? parsed.terminals : [];
    },

    async get(target) {
      const { stdout } = await runExec(hcBin, ['get', '--json', target], { timeoutMs: 15000 });
      return JSON.parse(stdout);
    },

    async setLabels(target, labels = {}) {
      const pairs = Object.entries(labels).map(([k, v]) => `${k}=${v == null ? '' : String(v)}`);
      if (pairs.length === 0) return '';
      const { stdout } = await runExec(hcBin, ['label', target, ...pairs], { timeoutMs: 15000 });
      return stdout.trim();
    },

    async run({ name, cwd, argv = [], labels = {}, noParent = true, bg = true, keep = false } = {}) {
      const args = ['run'];
      if (bg) args.push('--bg');
      if (noParent) args.push('--no-parent');
      if (keep) args.push('--keep');
      if (name) args.push('--name', name);
      if (cwd) args.push('--cwd', cwd);
      for (const [k, v] of Object.entries(labels)) {
        if (v !== undefined && v !== null && v !== '') {
          args.push('--label', `${k}=${String(v)}`);
        }
      }
      args.push('--json');
      if (argv.length > 0) {
        args.push('--', ...argv);
      }
      const { stdout } = await runExec(hcBin, args, { timeoutMs: 30000 });
      try {
        return JSON.parse(stdout);
      } catch {
        return { raw: stdout.trim() };
      }
    },

    async read(target, lines = 200) {
      const { stdout } = await runExec(
        hcBin,
        ['read', '--json', '--lines', String(lines), target],
        { timeoutMs: 15000 }
      );
      return JSON.parse(stdout);
    },

    async send(target, text, { force = false, wait = false, timeoutSeconds = 90, signal } = {}) {
      const args = ['send', '--json'];
      if (force) args.push('--force');
      if (wait) {
        args.push('--wait', '--timeout', String(timeoutSeconds));
      }
      args.push(target, text);
      const timeoutMs = wait ? (timeoutSeconds + 15) * 1000 : 30000;
      const { stdout } = await runExec(hcBin, args, { signal, timeoutMs });
      try {
        return JSON.parse(stdout);
      } catch {
        return { raw: stdout.trim() };
      }
    },

    async wait(target, { timeoutSeconds = 90, signal } = {}) {
      const { stdout } = await runExec(
        hcBin,
        ['wait', '--json', '--timeout', String(timeoutSeconds), target],
        { signal, timeoutMs: (timeoutSeconds + 15) * 1000 }
      );
      try {
        return JSON.parse(stdout);
      } catch {
        return { raw: stdout.trim() };
      }
    },

    async interrupt(target) {
      const { stdout } = await runExec(hcBin, ['interrupt', target], { timeoutMs: 15000 });
      return stdout.trim();
    },

    async keys(target, keyList) {
      const { stdout } = await runExec(hcBin, ['keys', target, ...keyList], { timeoutMs: 15000 });
      return stdout.trim();
    },

    async put(target, filePath) {
      const { stdout } = await runExec(hcBin, ['put', '--json', target, filePath], { timeoutMs: 60000 });
      return JSON.parse(stdout);
    },

    async rm(target) {
      const { stdout } = await runExec(hcBin, ['rm', target], { timeoutMs: 15000 });
      return stdout.trim();
    },
  };
}
