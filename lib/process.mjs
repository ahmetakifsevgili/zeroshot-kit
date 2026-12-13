import { spawn } from 'node:child_process';

export function spawnProgram(program, args, options = {}) {
  if (process.platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(program)) {
    return spawn(program, args, { windowsHide: true, ...options });
  }

  // cmd expands percent expressions even inside quotes. Keep batch arguments literal.
  const quote = (arg) => {
    if (/["%\r\n\0]/.test(arg)) throw new Error('Batch arguments cannot contain quotes, percent signs, or line breaks');
    return `"${arg.replace(/\\+$/, '$&$&')}"`;
  };
  const command = [program, ...args].map(quote).join(' ');
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/v:off', '/c', `"${command}"`], {
    windowsHide: true,
    windowsVerbatimArguments: true,
    ...options,
  });
}

export async function captureProgram(program, args, { timeout, ...options } = {}) {
  const child = spawnProgram(program, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  const maxChars = 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const stop = (error) => {
      clearTimeout(timer);
      child.kill();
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
