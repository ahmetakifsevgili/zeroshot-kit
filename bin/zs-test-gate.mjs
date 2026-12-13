import { spawn } from 'node:child_process';
import { parseTestGateArgs, resolveTestCommand, testTimeoutMs, validateTestCommand } from '../lib/test-gate.mjs';

const maxDiagnostic = 6000;
const windows = process.platform === 'win32';

function tail(text, limit) {
  if (limit <= 0) return '';
  const part = text.slice(-limit);
  return /^[\uDC00-\uDFFF]/.test(part) ? part.slice(1) : part;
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

  const test = parseTestGateArgs(process.argv.slice(2)) ?? await resolveTestCommand('.');
  ({ command } = test);
  if (test.source === 'zs-kit.json') validateTestCommand(command, 'zs-kit.json testCommand');

  if (!command) {
    send('accepted', 'no test command configured');
  } else {
    const { timeoutSec, source } = test;
    const timeoutMs = testTimeoutMs(timeoutSec, source === 'cli' ? '--timeout' : 'zs-kit.json timeoutSec');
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
