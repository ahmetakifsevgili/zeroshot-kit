import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';

export function resolveBatchProgram(program, env = process.env) {
  if (!program || /[\\/]/.test(program)) return program;
  const sourceEnv = env ?? process.env;
  const pathKey = Object.keys(sourceEnv).find((key) => key.toLowerCase() === 'path');
  const pathValue = pathKey ? sourceEnv[pathKey] : '';
  if (typeof pathValue !== 'string' || !pathValue) return program;

  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const candidate = resolve(dir, program);
    try {
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    } catch {
      // Ignore unreadable PATH entries.
    }
  }
  return program;
}

export function spawnProgram(program, args, options = {}) {
  if (process.platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(program)) {
    return spawn(program, args, { windowsHide: true, ...options });
  }

  const resolvedProgram = resolveBatchProgram(program, options.env);
  // cmd expands percent expressions even inside quotes. Keep batch arguments literal.
  const quote = (arg) => {
    if (/["%\r\n\0]/.test(arg)) throw new Error('Batch arguments cannot contain quotes, percent signs, or line breaks');
    return `"${arg.replace(/\\+$/, '$&$&')}"`;
  };
  const command = [resolvedProgram, ...args].map(quote).join(' ');
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/v:off', '/c', `"${command}"`], {
    windowsHide: true,
    windowsVerbatimArguments: true,
    ...options,
  });
}

export function terminateTree(child, { spawnFn = spawn, platform = process.platform } = {}) {
  if (!child?.pid) return;
  const safeKill = (signal) => {
    try {
      if (signal === undefined) child.kill();
      else child.kill(signal);
    } catch {
      // Ignore kill race or already-exited child.
    }
  };
  if (platform === 'win32') {
    try {
      const killer = spawnFn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
        stdio: 'ignore', windowsHide: true,
      });
      killer?.once?.('error', () => safeKill());
      killer?.once?.('exit', (code) => { if (code !== 0) safeKill(); });
      killer?.unref?.();
    } catch {
      safeKill();
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error?.code === 'ESRCH' || error?.code === 'EPERM') {
      safeKill('SIGKILL');
    } else {
      try {
        process.stderr.write(`${error?.message ?? error}\n`);
      } catch {
        // Never throw from terminateTree.
      }
      safeKill('SIGKILL');
    }
  }
}

export async function captureProgram(program, args, { timeout, ...options } = {}) {
  const child = spawnProgram(program, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  const maxChars = 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const stop = (error) => {
      clearTimeout(timer);
      terminateTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      reject(error);
    };
    const timer = timeout === undefined ? undefined : setTimeout(
      () => stop(new Error(`${program} timed out after ${timeout}ms`)), timeout,
    );
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (stdout.length + chunk.length > maxChars) stop(new Error(`${program} output exceeded ${maxChars} characters`));
      else stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`${program} exited with ${code ?? signal ?? 'unknown'}${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
      else resolve(stdout);
    });
  });
}
