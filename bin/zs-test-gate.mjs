import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const maxDiagnostic = 6000;
const windows = process.platform === 'win32';

function tail(text, limit) {
  if (limit <= 0) return '';
  const part = text.slice(-limit);
  return /^[\uDC00-\uDFFF]/.test(part) ? part.slice(1) : part;
}

async function readOptionalJson(file) {
  try {
    const text = await readFile(file, 'utf8');
    try {
      return { value: JSON.parse(text.replace(/^\uFEFF/, '')) };
    } catch {
      throw new Error('invalid JSON');
    }
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new Error(`${file}: ${error.message}`);
  }
}

function terminate(child) {
  if (!child.pid) return;
  if (windows) {
    const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore', windowsHide: true,
    });
    killer.once('error', () => child.kill());
    killer.once('exit', (code) => { if (code !== 0) child.kill(); });
    killer.unref();
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') process.stderr.write(`${error.message}\n`);
    }
  }
}

function runTest(command, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [], {
      shell: true, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let timedOut = false;
    let cleanupTimer;
    const timeout = setTimeout(() => {
      timedOut = true;
      cleanupTimer = setTimeout(() => {
        child.kill('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        resolve({ code: child.exitCode, signal: child.signalCode, timedOut, output });
      }, 2000);
      terminate(child);
    }, timeoutMs);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (chunk) => { output = tail(output + chunk, maxDiagnostic); });
    }
    child.once('error', (error) => {
      clearTimeout(timeout);
      clearTimeout(cleanupTimer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      clearTimeout(cleanupTimer);
      resolve({ code, signal, timedOut, output });
    });
  });
}

function send(verdict, message) {
  process.stdout.write(`${JSON.stringify({ output: null, signals: { verdict }, diagnostic: { message } })}\n`);
}

let command;
try {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  try {
    JSON.parse(input);
  } catch {
    throw new Error('Verifier input must be one JSON value');
  }

  const config = await readOptionalJson('zs-kit.json');
  let timeoutSec = 600;
  if (config) {
    command = config.value?.testCommand;
    timeoutSec = config.value?.timeoutSec ?? timeoutSec;
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) {
      throw new Error('zs-kit.json testCommand must be a nonempty command string');
    }
  } else {
    const script = (await readOptionalJson('package.json'))?.value?.scripts?.test;
    if (typeof script === 'string' && script.trim()) command = 'npm test';
  }

  if (!command) {
    send('accepted', 'no test command configured');
  } else {
    const timeoutMs = Math.round(timeoutSec * 1000);
    if (typeof timeoutSec !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new Error('zs-kit.json timeoutSec must correspond to 1–2147483647 milliseconds');
    }
    const { code, signal, timedOut, output } = await runTest(command, timeoutMs);
    const status = `exit code: ${code ?? 'unavailable'}${signal ? ` (${signal})` : ''}${timedOut ? `, timed out after ${timeoutSec}s` : ''}`;
    const header = `[tests] ${tail(command, 1500)} | ${status}`;
    const message = output ? `${header}\n${tail(output, maxDiagnostic - header.length - 1)}` : header;
    send(!timedOut && code === 0 ? 'accepted' : 'rejected', message);
  }
} catch (error) {
  const context = typeof command === 'string' ? ` ${tail(command, 1500)} | exit code: unavailable |` : '';
  const prefix = `[tests]${context} `;
  const message = `${prefix}${tail(error.message, maxDiagnostic - prefix.length)}`;
  process.stderr.write(`${message}\n`);
  send('rejected', message);
}
