#!/usr/bin/env node
// Transparent Codex CLI wrapper used by zeroshot (see README "Codex çıkış kodu ara katmanı").
// zeroshot treats a non-zero Codex exit after a completed turn as a failed attempt. This shim forwards
// stdout unchanged and, only in that exact case, reports exit 0 and says so on stderr.
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const LOG_PREFIX = 'zs-codex-shim:';
export const ownShimDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'shims', 'codex');

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const comparable = (path, platform) => (platform === 'win32' ? path.toLowerCase() : path);

// Returns { command, args } to spawn (never through a shell) or null when no real Codex is found.
export function resolveRealCodex({
  env = process.env,
  platform = process.platform,
  shimDir = ownShimDir,
  isFile: exists = isFile,
  execPath = process.execPath,
} = {}) {
  const override = env.ZS_CODEX_REAL;
  if (override) {
    return /\.c?m?js$/i.test(override)
      ? { command: execPath, args: [override] }
      : { command: override, args: [] };
  }
  const pathKey = Object.keys(env).find((key) =>
    (platform === 'win32' ? key.toUpperCase() === 'PATH' : key === 'PATH'));
  const separator = platform === 'win32' ? ';' : ':';
  const dirs = pathKey ? String(env[pathKey]).split(separator).filter(Boolean) : [];
  const own = comparable(resolve(shimDir), platform);
  for (const dir of dirs) {
    if (comparable(resolve(dir), platform) === own) continue;
    if (platform === 'win32') {
      if (!exists(join(dir, 'codex.cmd'))) continue;
      const entry = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (exists(entry)) return { command: execPath, args: [entry] };
    } else {
      const candidate = join(dir, 'codex');
      if (exists(candidate)) return { command: candidate, args: [] };
    }
  }
  return null;
}

// Tracks the last turn-level event seen on stdout. Non-JSON lines are ignored.
export function createTurnTracker() {
  let completed = false;
  return {
    feed(line) {
      const text = line.trim();
      if (!text) return;
      let event;
      try {
        event = JSON.parse(text);
      } catch {
        return;
      }
      if (!event || typeof event !== 'object' || Array.isArray(event)) return;
      if (event.type === 'turn.completed') completed = true;
      else if (event.type === 'turn.failed' || event.type === 'error') completed = false;
    },
    get completed() {
      return completed;
    },
  };
}

// code === null means the child was killed by a signal; that is never rewritten.
export function exitDecision({ code, completed }) {
  if (code === 0) return { exitCode: 0, log: null };
  if (code === null) return { exitCode: 1, log: null };
  if (completed) {
    return { exitCode: 0, log: `${LOG_PREFIX} codex exited ${code} after turn.completed; reporting 0` };
  }
  return { exitCode: code, log: null };
}

export function runShim(argv, {
  env = process.env,
  platform = process.platform,
  out = process.stdout,
  err = process.stderr,
} = {}) {
  const target = resolveRealCodex({ env, platform });
  if (!target) {
    err.write(`${LOG_PREFIX} real codex not found; set ZS_CODEX_REAL or put codex on PATH\n`);
    return Promise.resolve(127);
  }
  return new Promise((done) => {
    const child = spawn(target.command, [...target.args, ...argv], {
      env, stdio: ['inherit', 'pipe', 'inherit'], windowsHide: true,
    });
    const tracker = createTurnTracker();
    const decoder = new StringDecoder('utf8');
    let pending = '';
    const signals = ['SIGINT', 'SIGTERM', ...(platform === 'win32' ? ['SIGBREAK'] : [])];
    const forwarders = signals.map((signal) => {
      const forward = () => child.kill(signal);
      process.on(signal, forward);
      return [signal, forward];
    });
    const cleanup = () => {
      for (const [signal, forward] of forwarders) process.off(signal, forward);
    };

    child.stdout.on('data', (chunk) => {
      if (!out.write(chunk)) {
        child.stdout.pause();
        out.once('drain', () => child.stdout.resume());
      }
      const lines = (pending + decoder.write(chunk)).split('\n');
      pending = lines.pop();
      for (const line of lines) tracker.feed(line);
    });
    child.on('error', (error) => {
      cleanup();
      err.write(`${LOG_PREFIX} failed to start codex: ${error.message}\n`);
      done(127);
    });
    child.on('close', (code) => {
      cleanup();
      pending += decoder.end();
      if (pending) tracker.feed(pending);
      const { exitCode, log } = exitDecision({ code, completed: tracker.completed });
      if (log) err.write(`${log}\n`);
      done(exitCode);
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runShim(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
